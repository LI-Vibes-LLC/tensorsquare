import { readFilter, readsPrivateContext, synthesisReadSql } from './agents.js';
import { callsUncitedTool } from './textrefs.js';
import { foldCase, type DB } from './db/db.js';
import { readerPrincipal, type Principal, type Reader } from './principals.js';
import { citationsOutside, supersedeLink, recordIdsIn, getRecord, RecordError, type RecordRow } from './records.js';
import { findSecrets, findSecretsAcross } from './secrets.js';
import { normalizeQuote, nowIso, sha256hex } from './util.js';
import { createWorkItem, recordFingerprint, withdrawInvalidPending } from './work.js';
import { emptyShare, logScreen, screenAudits } from './yield.js';

// Commitments and decisions: what the owner (or someone they work with) promised, with a due date
// when one was given, and what was decided and why. ChatGPT reads each source record (or the digest
// of a long one) through the work queue and returns them as items, each with a quote copied from the
// record; TensorBank checks the quotes and keeps the items in their own table, linked to the record
// they came from and to the result record (so they are readable only where that result is:
// lineage covers Gmail, deny rules and rejection). The owner ticks them off, drops or edits them; an
// item the owner has touched survives the record being read again.

export const COMMIT_TASK = 'commitments';

/**
 * What a reading finds, by version: 2 added people and organizations (people.ts). Part of each
 * record's basis, so readings made by an older version are queued again.
 */
export const COMMIT_READING_VERSION = 2;

export const COMMIT_LIMITS = {
  /** Shorter records rarely hold one, and aren't worth a work item. */
  minChars: 200,
  /** Longer records are read through their digest. One record per work item (playbook max_items 1)
   * with a 24,000-token budget gives it 76,800 characters: a record this long is never cut short. */
  maxRecordChars: 60_000,
  itemsMax: 30,
  textMax: 300,
  whoMax: 80,
  whyMax: 400,
  /** Work items queued per scheduled run. */
  perRun: 25,
  /** When at least this share of recent readings found nothing (yield.ts emptyShare), half as many are queued per run. */
  lowYieldShare: 0.8,
};

/**
 * Wording a commitment or decision is made of (a promise, a request, a date to do something by, a decision). A record
 * read for the first time with none of it is skipped by the screen (one in SCREEN_AUDIT_EVERY read anyway: yield.ts).
 */
/** The screen's rules, as a version: records it skipped are looked at again when they change (QC322). */
const SCREEN_VERSION = 2;

const COMMITMENT_WORDING =
  /\b(i'll|i will|we'll|we will|you'll|you will|they'll|will (send|do|check|call|email|follow|fix|update|review|ship|deliver|get|make|write|book|pay|share|finish)|going to|by (monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|next|the end|end of|eod|eow|\d)|deadline|due (on|by|date)|remind me|follow[- ]?up|to-?do|action items?|promis\w*|commit\w*|decid\w*|decision|agreed|let's|we should|need to|needs to|must|plan to|asked (me|you|him|her|them) to|please)\b/i;

/**
 * Signs of the people and organizations a reading also finds (playbooks/commitments.md People): a title, an email or
 * handle, an organization's form or a role, or a capitalized two-word name inside a sentence. A record with these is
 * read even without commitment wording.
 */
const PEOPLE_SIGNS = {
  test(text: string): boolean {
    return PEOPLE_WORDS.test(text) || PEOPLE_NAMES.test(text);
  },
};
const PEOPLE_WORDS =
  /[\w.+-]+@[\w-]+\.\w|(^|\s)@\w{2,}|\b(llc|inc|ltd|gmbh|corp|plc|company|agency|studio|firm|client|customer|supplier|vendor|accountant|lawyer|attorney|solicitor|consultant|designer|developer|contractor|manager|director|ceo|cto|cfo|founder|partner|colleague|recruiter|landlord|doctor|dentist|contact)\b/i;
/** Case matters here: a title before a name, or two capitalized words inside a sentence (Ana Ruiz, Acme Studio). */
const PEOPLE_NAMES = /\b(Mr|Mrs|Ms|Dr|Prof)\.?\s+[A-Z]|[a-z,;:] [A-Z][a-z]+ [A-Z][a-z]+/;

export interface CommitmentItemInput {
  kind: 'commitment' | 'decision';
  text: string;
  who?: string | null | undefined;
  due_date?: string | null | undefined;
  why?: string | null | undefined;
  quote: string;
}

export interface CommitmentRow {
  id: string;
  kind: 'commitment' | 'decision';
  text: string;
  who: string | null;
  due_date: string | null;
  why: string | null;
  quote: string;
  source_record_id: string;
  result_record_id: string | null;
  project: string | null;
  status: 'open' | 'done' | 'dropped';
  owner_set: 0 | 1;
  /** Records the item depends on beyond its source and reading (JSON list, add only): those the owner's edits cite, and
   * earlier readings an owner-kept item was carried over from (it keeps their read limits). */
  cites: string;
  /** 1 once the owner's text held what an uncited TensorBank tool returned (add only): for unlimited owner apps only. */
  private?: number;
  /** 1 once a record it cites was released from a lineage hold (records.ts holdDescendants): the owner's only. */
  held?: number;
  created_at: string;
  updated_at: string;
  done_at: string | null;
}

const norm = (s: string) => normalizeQuote(s);

/**
 * A commitment's identity across readings of the same record (its kind and text, loosely; afterCommitments also matches
 * who): what commitments.fingerprint holds. Not work.ts commitmentStateHash, which is what a briefing saw of it.
 */
export function commitmentIdentity(sourceId: string, kind: string, text: string): string {
  return sha256hex(`${sourceId}\n${kind}\n${norm(text).toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, '')}`);
}

function validDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s && t > Date.parse('2000-01-01') && t < Date.parse('2100-01-01');
}

/** Checks submitted items against the work item's records; returns errors (by position) or the items. */
export function validateCommitments(items: unknown, records: Map<string, RecordRow>): { errors: string[]; items: CommitmentItemInput[] } {
  if (!Array.isArray(items)) {
    return {
      errors: [
        items === undefined
          ? 'items is required for this task: a list (empty if the record holds none). If your tensorbank_submit_result tool shows no items or people field, your copy of the TensorBank tool list is out of date: tell the owner to refresh the TensorBank connector (or reconnect it), then submit again.'
          : 'items must be a list (empty if the record holds none).',
      ],
      items: [],
    };
  }
  const errors: string[] = [];
  if (items.length > COMMIT_LIMITS.itemsMax) errors.push(`At most ${COMMIT_LIMITS.itemsMax} items.`);
  const bodies = [...records.values()].map((r) => norm(r.body_md));
  const out: CommitmentItemInput[] = [];
  items.slice(0, COMMIT_LIMITS.itemsMax).forEach((raw, i) => {
    const it = (raw ?? {}) as Partial<Record<keyof CommitmentItemInput, unknown>>;
    const text = typeof it.text === 'string' ? it.text.trim() : '';
    const quote = typeof it.quote === 'string' ? norm(it.quote) : '';
    const who = typeof it.who === 'string' && it.who.trim() ? it.who.trim() : null;
    const why = typeof it.why === 'string' && it.why.trim() ? it.why.trim() : null;
    const due = typeof it.due_date === 'string' && it.due_date.trim() ? it.due_date.trim() : null;
    if (it.kind !== 'commitment' && it.kind !== 'decision') errors.push(`items[${i}].kind must be "commitment" or "decision".`);
    if (text.length < 3 || text.length > COMMIT_LIMITS.textMax) errors.push(`items[${i}].text must be 3-${COMMIT_LIMITS.textMax} characters.`);
    if (who && who.length > COMMIT_LIMITS.whoMax) errors.push(`items[${i}].who must be at most ${COMMIT_LIMITS.whoMax} characters.`);
    if (why && why.length > COMMIT_LIMITS.whyMax) errors.push(`items[${i}].why must be at most ${COMMIT_LIMITS.whyMax} characters.`);
    if (due && !validDate(due)) errors.push(`items[${i}].due_date must be a date as YYYY-MM-DD (or left out).`);
    if (quote.length < 8 || quote.length > 500) errors.push(`items[${i}].quote must be 8-500 characters copied from the record.`);
    else if (!bodies.some((b) => b.includes(quote))) errors.push(`items[${i}].quote does not appear verbatim in the record.`);
    // A citation may name only the record read (its readers are the item's readers); any other would be
    // a reference, and a claim, that escapes the limits of the record it names.
    for (const id of citationsOutside([text, who ?? '', why ?? '', quote].join('\n'), records)) errors.push(`items[${i}] cites [${id}], which is not one of this work item's records.`);
    out.push({ kind: it.kind === 'decision' ? 'decision' : 'commitment', text, who, due_date: due, why, quote });
  });
  // All of them together, and each item's fields with each other (stored and shown as one item, in more than one order:
  // a name in its text and the value in its quote is a credential, whatever lies between them here: QC336-2).
  const secrets = [
    ...new Set([...findSecrets(out.flatMap((x) => [x.text, x.who ?? '', x.why ?? '', x.quote]).join('\n')), ...out.flatMap((x) => findSecretsAcross([x.text, x.who, x.why, x.quote]))]),
  ];
  if (secrets.length) errors.push(`The items contain ${secrets.join(' and ')}. Leave credentials out.`);
  return { errors, items: out };
}

/**
 * After a commitments result is stored (inside submitResult's transaction): the record's items are
 * replaced by the new reading, except those the owner has touched (kept as the owner left them, now
 * linked to the new result). The result supersedes the previous one; both are archived (fetchable,
 * not searched: the items are what the owner works with).
 */
export function afterCommitments(db: DB, params: Record<string, unknown>, resultId: string, items: CommitmentItemInput[]): void {
  const sourceId = String(params.record_id ?? '');
  const source = sourceId ? getRecord(db, sourceId) : undefined;
  if (!source) return;
  const now = nowIso();
  db.prepare("UPDATE records SET lifecycle_state = 'archived' WHERE id = ?").run(resultId);
  const prev = db.prepare('SELECT result_record_id FROM commitment_runs WHERE record_id = ?').get(sourceId) as { result_record_id: string | null } | undefined;
  if (prev?.result_record_id && prev.result_record_id !== resultId) {
    db.prepare("UPDATE records SET lifecycle_state = 'superseded', updated_at = ? WHERE id = ? AND lifecycle_state IN ('active', 'archived')").run(now, prev.result_record_id);
    supersedeLink(db, resultId, prev.result_record_id);
  }
  db.prepare(
    `INSERT INTO commitment_runs (record_id, basis, result_record_id, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (record_id) DO UPDATE SET basis = excluded.basis, result_record_id = excluded.result_record_id, updated_at = excluded.updated_at`,
  ).run(sourceId, String(params.basis ?? ''), resultId, now);
  const existing = db
    .prepare('SELECT id, fingerprint, owner_set, who, due_date, quote, extracted_who, extracted_due, extracted_known, result_record_id, cites FROM commitments WHERE source_record_id = ?')
    .all(sourceId) as {
    id: string;
    fingerprint: string;
    owner_set: number;
    who: string | null;
    due_date: string | null;
    quote: string;
    extracted_who: string | null;
    extracted_due: string | null;
    extracted_known: number;
    result_record_id: string | null;
    cites: string;
  }[];
  // Which existing row each item is (the same obligation read again), by kind and text (loosely), then, most certain
  // first: the same quote (the words it came from; the owner never edits them), who and due date; quote and who; who and
  // due date; quote; who. Each row is matched once, across the whole reading, before any item takes a looser match, so two
  // alike obligations (the same action for two clients, say) never trade places or the owner's status. The same action
  // owed by someone else is another obligation. An exact repeat within one reading (every field the same) counts once.
  // A row the owner has marked or edited is taken only by an item with its quote, and the who and due date it was read
  // with (kept apart from the owner's edits): anything less certain may be a new obligation alike (another person's, the
  // next occurrence), which is added open while the owner's row stays as they left it.
  const seen = new Set<string>();
  const list = items.filter((it) => {
    const exact = JSON.stringify([it.kind, norm(it.text).toLowerCase(), norm(it.who ?? '').toLowerCase(), it.due_date ?? '', norm(it.why ?? ''), it.quote]);
    if (seen.has(exact)) return false;
    seen.add(exact);
    return true;
  });
  const fps = list.map((it) => commitmentIdentity(sourceId, it.kind, it.text));
  type Row = (typeof existing)[number];
  const sameWho = (a: string | null | undefined, b: string | null | undefined) => norm(a ?? '').toLowerCase() === norm(b ?? '').toLowerCase();
  const sameQuote = (e: Row, it: CommitmentItemInput) => norm(e.quote) === norm(it.quote);
  const sameDue = (e: Row, it: CommitmentItemInput) => (e.due_date ?? '') === (it.due_date ?? '');
  // As read: extracted_known says the read values are kept (a null among them is a who or date the reading didn't give);
  // only rows stored before they were kept fall back to their current values.
  const readAs = (e: Row, it: CommitmentItemInput) =>
    sameQuote(e, it) &&
    (e.extracted_known
      ? sameWho(e.extracted_who, it.who) && (e.extracted_due ?? '') === (it.due_date ?? '')
      : sameWho(e.who, it.who) && (e.due_date ?? '') === (it.due_date ?? ''));
  const passes: ((e: Row, it: CommitmentItemInput) => boolean)[] = [
    (e, it) => (e.owner_set ? readAs(e, it) : sameQuote(e, it) && sameWho(e.who, it.who) && sameDue(e, it)),
    (e, it) => !e.owner_set && sameQuote(e, it) && sameWho(e.who, it.who),
    (e, it) => !e.owner_set && sameWho(e.who, it.who) && sameDue(e, it),
    (e, it) => !e.owner_set && sameQuote(e, it),
    (e, it) => !e.owner_set && sameWho(e.who, it.who),
  ];
  const match = new Map<number, Row>();
  const kept = new Set<string>();
  for (const pass of passes) {
    list.forEach((it, n) => {
      if (match.has(n)) return;
      const e = existing.find((x) => !kept.has(x.id) && x.fingerprint === fps[n] && pass(x, it));
      if (e) (match.set(n, e), kept.add(e.id));
    });
  }
  const insert = db.prepare(
    `INSERT INTO commitments (id, kind, text, who, due_date, why, quote, source_record_id, result_record_id, project, status, owner_set, fingerprint, extracted_who, extracted_due, extracted_known, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 0, ?, ?, ?, 1, ?, ?)`,
  );
  const refresh = db.prepare(
    'UPDATE commitments SET text = ?, who = ?, due_date = ?, why = ?, quote = ?, extracted_who = ?, extracted_due = ?, extracted_known = 1, result_record_id = ?, project = ?, updated_at = ? WHERE id = ?',
  );
  // The project is always the source record's (the owner doesn't set it), so it follows the record.
  // An item the owner kept is carried to the new reading, and keeps every earlier reading it came through as a
  // dependency (cites, add only): an earlier reading's limits (a sensitive tag, say) still bound who may read it.
  const relinkStmt = db.prepare('UPDATE commitments SET result_record_id = ?, project = ?, cites = ?, updated_at = ? WHERE id = ?');
  const relink = (e: Row) => {
    const cites = new Set(JSON.parse(e.cites || '[]') as string[]);
    if (e.result_record_id && e.result_record_id !== resultId) cites.add(e.result_record_id);
    relinkStmt.run(resultId, source.project, JSON.stringify([...cites]), now, e.id);
  };
  list.forEach((it, n) => {
    const old = match.get(n);
    if (old) {
      if (old.owner_set) relink(old);
      else refresh.run(it.text, it.who ?? null, it.due_date ?? null, it.why ?? null, it.quote, it.who ?? null, it.due_date ?? null, resultId, source.project, now, old.id);
    } else {
      const id = `cmt_${sha256hex(`${fps[n]}\n${n}\n${now}`).slice(0, 26)}`;
      insert.run(id, it.kind, it.text, it.who ?? null, it.due_date ?? null, it.why ?? null, it.quote, sourceId, resultId, source.project, fps[n], it.who ?? null, it.due_date ?? null, now, now);
      kept.add(id);
    }
  });
  // Items the new reading no longer finds go, unless the owner has touched them (then they stay,
  // linked to the new result so they keep its read limits).
  for (const e of existing) {
    if (kept.has(e.id)) continue;
    if (e.owner_set) relink(e);
    else db.prepare('DELETE FROM commitments WHERE id = ?').run(e.id);
  }
}

/**
 * What a record is read from: itself, or for a long one its current digest (if it has one yet) that scheduled work may
 * read (not rejected): an unusable digest would only be withdrawn, and keep taking a place in each run.
 */
function inputFor(db: DB, r: { id: string; len: number }): RecordRow | undefined {
  if (r.len <= COMMIT_LIMITS.maxRecordChars) return getRecord(db, r.id);
  const dc = synthesisReadSql('x');
  const d = db.prepare(`SELECT d.digest_record_id AS id FROM digests d JOIN records x ON x.id = d.digest_record_id WHERE d.record_id = ? AND x.stale = 0 AND x.lifecycle_state = 'active' AND ${dc.sql}`).get(r.id, ...dc.args) as
    | { id: string }
    | undefined;
  return d ? getRecord(db, d.id) : undefined;
}

/**
 * Queues reading records for commitments: source records apps may read (not rejected), long enough,
 * whose current text (or digest) hasn't been read yet. A few per run, newest first.
 */
export function scheduleCommitments(db: DB, opts: { only?: string } = {}): string[] {
  // Pending work a worker would only withdraw (an input deleted or rejected since) no longer holds its place in the queue.
  withdrawInvalidPending(db, COMMIT_TASK);
  const cond = synthesisReadSql('r');
  const rows = db
    .prepare(
      // Its size in bytes (UTF-8): never less than its length as the item gives it (UTF-16 units), so a record judged short
      // enough to read whole is never cut short (an emoji is one character, two units, four bytes).
      `SELECT r.id, length(CAST(r.body_md AS BLOB)) AS len, cr.basis FROM records r LEFT JOIN commitment_runs cr ON cr.record_id = r.id
       WHERE r.kind = 'source' AND r.lifecycle_state = 'active' AND r.is_fixture = 0 AND ${cond.sql}
         -- Long enough to read, or read before (one cut short since is read again, so what it no longer says goes).
         AND (length(r.body_md) >= ? OR cr.record_id IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM work_items w WHERE w.task = ? AND w.status = 'pending' AND json_extract(w.params, '$.record_id') = r.id)
         -- One record only (a record's Used by: dependents.ts, QC392-9), whatever the per-run limit.
         AND (@only IS NULL OR r.id = @only)
       ORDER BY r.updated_at DESC`,
    )
    .all(...cond.args, COMMIT_LIMITS.minChars, COMMIT_TASK, { only: opts.only ?? null }) as { id: string; len: number; basis: string | null }[];
  const queued: string[] = [];
  // Fewer per run while readings rarely find anything.
  const perRun = (emptyShare(db, COMMIT_TASK) ?? 0) >= COMMIT_LIMITS.lowYieldShare ? Math.ceil(COMMIT_LIMITS.perRun / 2) : COMMIT_LIMITS.perRun;
  return db.transaction(() => {
    for (const r of rows) {
      if (!opts.only && queued.length >= perRun) break;
      const input = inputFor(db, r);
      if (!input) continue; // a long record without a digest yet
      const basis = `v${COMMIT_READING_VERSION}:${input.id}:${recordFingerprint(input)}`;
      if (r.basis === basis) continue;
      // The screen: a record never read (none, or only skipped by the screen), with no commitment wording and no sign of
      // people, is remembered as skipped by this screen (its basis under SCREEN_VERSION: a changed screen looks again)
      // unless it is one of the screen's audits. A digest always goes through; a record read before is always read
      // again, so what its earlier reading found is replaced.
      const skippedAs = `screened:${SCREEN_VERSION}:${basis}`;
      if (r.basis === skippedAs) continue;
      let screen: 'audit' | undefined;
      const neverRead = r.basis === null || r.basis.startsWith('screened:');
      if (neverRead && input.id === r.id && !COMMITMENT_WORDING.test(`${input.title}\n${input.body_md}`) && !PEOPLE_SIGNS.test(`${input.title}\n${input.body_md}`)) {
        if (!screenAudits(r.id, basis)) {
          db.prepare(
            'INSERT INTO commitment_runs (record_id, basis, result_record_id, updated_at) VALUES (?, ?, NULL, ?) ON CONFLICT (record_id) DO UPDATE SET basis = excluded.basis, updated_at = excluded.updated_at WHERE commitment_runs.result_record_id IS NULL',
          ).run(r.id, skippedAs, nowIso());
          logScreen(db, COMMIT_TASK, r.id, 'skipped');
          continue;
        }
        screen = 'audit';
        logScreen(db, COMMIT_TASK, r.id, 'audit');
      }
      queued.push(createWorkItem(db, COMMIT_TASK, [input.id], false, { record_id: r.id, basis, via_digest: input.id !== r.id, ...(screen ? { screen } : {}) }));
    }
    return queued;
  })();
}

export interface CommitmentFilter {
  /** One person's (people.ts): the entity and every name it goes by. */
  person?: { id: string; names: string[] } | undefined;
  /** closed: done or dropped (applied before any limit). */
  status?: 'open' | 'done' | 'dropped' | 'closed' | 'all' | undefined;
  kind?: 'commitment' | 'decision' | undefined;
  project?: string | undefined;
  /** Open commitments due within this many days (overdue included). */
  dueWithinDays?: number | undefined;
  /** Only these commitments. */
  ids?: string[] | undefined;
  limit?: number | undefined;
  /** Items to skip (paging through more than one limit's worth). */
  offset?: number | undefined;
}

export type CommitmentView = CommitmentRow & { source_title: string | null; source_type: string | null };

/** Items, with their record's title; with a principal, only those it may read (result and source). */
export function listCommitments(db: DB, f: CommitmentFilter, reader: Reader): CommitmentView[] {
  const principal = readerPrincipal(reader);
  const { from, args, order } = commitmentQuery(f, principal);
  const rows = db
    .prepare(`SELECT c.*, s.project AS project, s.title AS source_title, s.type AS source_type ${from} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .all(...args, Math.min(f.limit ?? 200, 500), Math.max(0, f.offset ?? 0)) as (CommitmentView & { extracted_who?: unknown; extracted_due?: unknown; extracted_known?: unknown })[];
  return rows.map((r) => publicCommitment(r) as CommitmentView);
}

/** How many items listCommitments would page through (limit and offset aside). */
export function countCommitments(db: DB, f: CommitmentFilter, reader: Reader): number {
  const { from, args } = commitmentQuery(f, readerPrincipal(reader));
  return (db.prepare(`SELECT COUNT(*) AS n ${from}`).get(...args) as { n: number }).n;
}

/**
 * No earlier reading the item was carried over from (a commitments result in its cites, known by the task that wrote it,
 * whatever its type now) is rejected or being deleted.
 */
export const PRIOR_READINGS_LIVE = `NOT EXISTS (SELECT 1 FROM json_each(c.cites) pj JOIN records px ON px.id = pj.value
  WHERE (EXISTS (SELECT 1 FROM enrichments pen WHERE pen.record_id = px.id AND pen.task = 'commitments')
         -- A reading that came in a package (packages.ts, QC401-11): its task kept without the work history.
         OR EXISTS (SELECT 1 FROM reading_provenance prv WHERE prv.record_id = px.id AND prv.task = 'commitments'))
    AND (px.review_state = 'rejected' OR px.lifecycle_state IN ('deleted', 'deletion_pending')))`;

function commitmentQuery(f: CommitmentFilter, principal?: Principal): { from: string; args: unknown[]; order: string } {
  const where: string[] = [];
  const args: unknown[] = [];
  if (f.status === 'closed') where.push("c.status IN ('done', 'dropped')");
  else if (f.status && f.status !== 'all') (where.push('c.status = ?'), args.push(f.status));
  if (f.kind) (where.push('c.kind = ?'), args.push(f.kind));
  // Just these (an MCP event re-checking the commitments it names: events.ts).
  if (f.ids) (where.push('c.id IN (SELECT value FROM json_each(?))'), args.push(JSON.stringify(f.ids)));
  // A record's project as it is now (moved since the reading, its items move with it).
  if (f.project) (where.push('tb_fold(s.project) IS tb_fold(?)'), args.push(f.project));
  // One person's: in records that mention them, naming them as who or in the text (before the limit).
  if (f.person) {
    where.push(
      `EXISTS (SELECT 1 FROM entity_mentions pm WHERE pm.entity_id = ? AND pm.record_id = c.source_record_id)
       AND (tb_fold(COALESCE(c.who, '')) IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM json_each(?) pn WHERE instr(tb_fold(c.text), pn.value) > 0))`,
    );
    // Folded alike on both sides (tb_fold: full Unicode case folding; SQLite's lower() is ASCII only).
    const names = JSON.stringify(f.person.names.map((n) => foldCase(n)));
    args.push(f.person.id, names, names);
  }
  if (f.dueWithinDays !== undefined) {
    where.push("c.kind = 'commitment' AND c.due_date IS NOT NULL AND c.due_date <= ?");
    args.push(new Date(Date.now() + f.dueWithinDays * 86400_000).toISOString().slice(0, 10));
  }
  // Items of records being deleted are gone with them (cascade); a rejected result's items go too, and so do those of a
  // result (the reading they came from) being deleted.
  // An earlier reading an owner-kept item was carried over from (in cites) counts the same: rejected or being deleted, the
  // item goes from every view, the owner's included.
  where.push("s.lifecycle_state NOT IN ('deleted', 'deletion_pending')", "(rr.id IS NULL OR (rr.review_state <> 'rejected' AND rr.lifecycle_state NOT IN ('deleted', 'deletion_pending')))", PRIOR_READINGS_LIVE);
  if (principal) {
    const rs = readFilter(principal, 'rr');
    const sr = readFilter(principal, 's');
    where.push(`(rr.id IS NOT NULL AND ${rs.sql})`, sr.sql);
    args.push(...rs.args, ...sr.args);
    // And every record the owner's edits cite.
    const cr = readFilter(principal, 'cx');
    where.push(`NOT EXISTS (SELECT 1 FROM json_each(c.cites) j WHERE NOT EXISTS (SELECT 1 FROM records cx WHERE cx.id = j.value AND ${cr.sql}))`);
    args.push(...cr.args);
    // And not one the owner made private (an uncited tool's output in its text), unless the reader may see that.
    if (!readsPrivateContext(principal)) where.push('c.private = 0');
    // Nor one held (a record it cites was released from a hold since: what it says may be unverified): the owner's only.
    where.push('c.held = 0');
  }
  // The id last: a total order, so pages neither repeat nor skip items.
  const order = f.dueWithinDays !== undefined ? 'c.due_date, c.created_at, c.id' : "CASE c.status WHEN 'open' THEN 0 ELSE 1 END, c.due_date IS NULL, c.due_date, c.created_at DESC, c.id";
  return {
    from: `FROM commitments c JOIN records s ON s.id = c.source_record_id LEFT JOIN records rr ON rr.id = c.result_record_id WHERE ${where.join(' AND ')}`,
    args,
    order,
  };
}

/**
 * The owner has reviewed a held item (a record it cites was released from a lineage hold) and releases it to their apps:
 * only the hold goes; what it cites and whether it is private still bound who sees it. Refused if it changed since.
 */
export function releaseCommitmentHold(db: DB, id: string, expectedUpdatedAt: string): 'released' | 'not_found' | 'changed' {
  return db.transaction(() => {
    const c = db.prepare('SELECT updated_at FROM commitments WHERE id = ?').get(id) as { updated_at: string } | undefined;
    if (!c) return 'not_found';
    if (c.updated_at !== expectedUpdatedAt) return 'changed';
    db.prepare('UPDATE commitments SET held = 0, updated_at = ? WHERE id = ?').run(nowIso(), id);
    return 'released';
  })();
}

/** The owner's change to an item: its status, or its text, who or due date. It is then kept as set. */
export function updateCommitment(
  db: DB,
  id: string,
  patch: { status?: 'open' | 'done' | 'dropped' | undefined; text?: string | undefined; who?: string | null | undefined; due_date?: string | null | undefined },
  expectedUpdatedAt?: string,
): CommitmentRow | 'changed' | undefined {
  return db.transaction(() => updateCommitmentLocked(db, id, patch, expectedUpdatedAt))();
}

function updateCommitmentLocked(
  db: DB,
  id: string,
  patch: { status?: 'open' | 'done' | 'dropped' | undefined; text?: string | undefined; who?: string | null | undefined; due_date?: string | null | undefined },
  expectedUpdatedAt: string | undefined,
): CommitmentRow | 'changed' | undefined {
  const cur = db.prepare('SELECT * FROM commitments WHERE id = ?').get(id) as CommitmentRow | undefined;
  if (!cur) return undefined;
  // The item as the owner saw it: changed since (a reread refreshing it, another tab), nothing is written over it.
  if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== cur.updated_at) return 'changed';
  const now = nowIso();
  const text = patch.text !== undefined ? patch.text.trim().slice(0, COMMIT_LIMITS.textMax) || cur.text : cur.text;
  // Only an explicit null (or empty) removes the date: one that isn't a real date in range is refused, never stored as no
  // date over the one the item has (QC348-3).
  if (patch.due_date && !validDate(patch.due_date)) throw new RecordError('That due date isn\'t a real date between 2000 and 2099. Nothing was changed.');
  const due = patch.due_date === undefined ? cur.due_date : patch.due_date || null;
  const status = patch.status ?? cur.status;
  const who = patch.who === undefined ? cur.who : patch.who?.trim().slice(0, COMMIT_LIMITS.whoMax) || null;
  // The item as it will be stored and returned (its text and who, with the reason and quote it keeps), each field with
  // each other: a name in one and its value in another is a credential, refused as one in either is (QC331-1, QC335-1).
  if (text !== cur.text || who !== cur.who) {
    const found = findSecretsAcross([text, who, cur.why, cur.quote]);
    if (found.length) throw new RecordError(`This item would contain ${found.join(' and ')}. Remove it and save again.`);
  }
  // Records any of the item's text cites (what, who, why, the quote) bound who may read it, like any
  // record's citations (add only).
  // Every record id it names, existing or not (one missing, say from a restored older bank, withholds the item until it is
  // there and readable).
  const cites = [...new Set([...(JSON.parse(cur.cites || '[]') as string[]), ...recordIdsIn([text, who ?? '', cur.why ?? '', cur.quote].join('\n'))])];
  // What an uncited TensorBank tool returned, typed in by the owner, makes the item private (add only): for the owner's
  // unlimited apps only (listing's readsPrivateContext). Read from the source, an item is bounded by its record already.
  const priv = cur.private === 1 || callsUncitedTool([text, who ?? ''].join('\n')) ? 1 : 0;
  db.prepare('UPDATE commitments SET status = ?, text = ?, who = ?, due_date = ?, cites = ?, private = ?, owner_set = 1, done_at = ?, updated_at = ? WHERE id = ?').run(
    status,
    text,
    who,
    due,
    JSON.stringify(cites),
    priv,
    status === 'done' ? (cur.done_at ?? now) : null,
    now,
    id,
  );
  return publicCommitment(db.prepare('SELECT * FROM commitments WHERE id = ?').get(id) as CommitmentRow);
}

/** What a commitment shows, wherever it is returned: never the who and date as first read (kept only to match readings). */
export function publicCommitment<T extends object>(row: T): Omit<T, 'extracted_who' | 'extracted_due' | 'extracted_known'> {
  const { extracted_who: _w, extracted_due: _d, extracted_known: _k, ...c } = row as T & { extracted_who?: unknown; extracted_due?: unknown; extracted_known?: unknown };
  return c;
}

/** Counts for Today and the screen. */
export function commitmentCounts(db: DB): { open: number; overdue: number; due_week: number; decisions_week: number } {
  const today = new Date().toISOString().slice(0, 10);
  const week = new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10);
  const weekAgo = new Date(Date.now() - 7 * 86400_000).toISOString();
  // The same items listCommitments shows: source not being deleted, reading not rejected.
  const live = `EXISTS (SELECT 1 FROM records s WHERE s.id = c.source_record_id AND s.lifecycle_state NOT IN ('deleted', 'deletion_pending')) AND NOT EXISTS (SELECT 1 FROM records rr WHERE rr.id = c.result_record_id AND (rr.review_state = 'rejected' OR rr.lifecycle_state IN ('deleted', 'deletion_pending'))) AND ${PRIOR_READINGS_LIVE}`;
  const one = (sql: string, ...a: unknown[]) => (db.prepare(`SELECT COUNT(*) AS n FROM commitments c WHERE ${live} AND ${sql}`).get(...a) as { n: number }).n;
  return {
    open: one("c.kind = 'commitment' AND c.status = 'open'"),
    overdue: one("c.kind = 'commitment' AND c.status = 'open' AND c.due_date < ?", today),
    due_week: one("c.kind = 'commitment' AND c.status = 'open' AND c.due_date >= ? AND c.due_date <= ?", today, week),
    decisions_week: one("c.kind = 'decision' AND c.created_at >= ?", weekAgo),
  };
}

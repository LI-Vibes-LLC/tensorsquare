import { foldCase, type DB } from './db/db.js';
import { indexRecord } from './search/indexer.js';
import { EDGE_LIMITS, edgeRefusal, RELATIONS, type EdgeBy, type Relation } from './relations.js';
import { findSecrets, findSecretsAcross, redactJoined, TooManyToCheck } from './secrets.js';
import { ruleTags, sourceRule } from './sources.js';
import { callsUncitedTool, recordIdsIn, uncitedToolsIn } from './textrefs.js';
import { ID_PATTERN, newId, nowIso, sha256hex } from './util.js';

/** An inline citation of a record: [rec_…]. */
const CITATION_ID_RE = new RegExp(`\\[(rec_${ID_PATTERN})\\]`, 'g');

export type OriginKind = 'source' | 'owner' | 'ai' | 'agent' | 'system';
export type ReviewState = 'unreviewed' | 'suggested' | 'confirmed' | 'disputed' | 'rejected';
export type LifecycleState = 'active' | 'superseded' | 'archived' | 'deletion_pending' | 'deleted';

export interface RecordRow {
  id: string;
  kind: 'source' | 'derived';
  type: string;
  title: string;
  project: string | null;
  /** The project the source last gave it (source records); differs from project once the owner moves it. */
  source_project?: string | null;
  /** 0 for records from before source projects were tracked: source_project is a guess. */
  source_project_known?: number;
  /** 1 once the owner chose the project: sources never move the record again. */
  project_owner_set?: number;
  source: string;
  source_ref: string | null;
  original_sha256: string | null;
  body_md: string;
  body_sha256: string;
  current_revision_id: string | null;
  revision_count: number;
  origin_kind: OriginKind;
  origin_principal_id: string | null;
  processing_state: string;
  review_state: ReviewState;
  lifecycle_state: LifecycleState;
  owner_override: 0 | 1;
  stale: 0 | 1;
  pinned: 0 | 1;
  importance: number;
  is_fixture: 0 | 1;
  source_created_at: string | null;
  source_modified_at: string | null;
  observed_at: string | null;
  verified_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface NewRecord {
  kind: 'source' | 'derived';
  type: string;
  title: string;
  project?: string | null;
  source: string;
  sourceRef?: string | null;
  originalSha256?: string | null;
  bodyMd: string;
  originKind: OriginKind;
  originPrincipalId?: string | null;
  /** Who created it: 'owner', 'system', 'source' or a principal id. */
  actor?: string;
  reviewState?: ReviewState;
  isFixture?: boolean;
  tags?: string[];
  tagOrigin?: 'source' | 'rule' | 'ai' | 'owner';
  sourceCreatedAt?: string | null;
  sourceModifiedAt?: string | null;
  observedAt?: string | null;
  /** Shown on the first revision, e.g. which app saved it. */
  note?: string | null;
}

export const RECORD_LIMITS = { titleMax: 300, bodyMax: 2_000_000, tagMax: 40, tagsMax: 30, projectMax: 80, typeMax: 40 };

export class RecordError extends Error {
  constructor(
    message: string,
    readonly code: 'not_found' | 'invalid' | 'conflict' = 'invalid',
  ) {
    super(message);
  }
}

/**
 * Refuses text containing a credential before it is stored anywhere (records, revisions, the index,
 * work parameters). Everything stored can reach the GUI and connected apps.
 */
export function refuseCredentials(fields: (string | null | undefined)[]): void {
  const found = findSecrets(fields.filter((f): f is string => !!f).join('\n'));
  if (found.length) throw new RecordError(`This contains ${found.join(' and ')}. TensorBank does not store credentials; remove it and try again.`);
}

export function normalizeTag(tag: string): string | null {
  const t = tag
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}\-_./]/gu, '')
    .slice(0, RECORD_LIMITS.tagMax);
  // Checked as stored: removing punctuation can turn an innocent-looking value into a credential.
  return t && !findSecrets(t).length ? t : null;
}

export function normalizeTags(tags: readonly string[]): string[] {
  const out = [...new Set(tags.map(normalizeTag).filter((t): t is string => t !== null))];
  if (out.length > RECORD_LIMITS.tagsMax) throw new RecordError(`At most ${RECORD_LIMITS.tagsMax} tags`);
  return out.sort();
}

/**
 * The project a name as received means (projects.ts): the target of its alias, which may be "no
 * project" (a folder such as System32 is not a project), else the name itself.
 */
export function canonicalProject(db: DB, project: string | null): string | null {
  if (!project) return null;
  const alias = db.prepare('SELECT canonical FROM project_aliases WHERE alias_folded = ?').get(foldCase(project)) as { canonical: string | null } | undefined;
  return alias ? alias.canonical : project;
}

function normalizeProject(p: string | null | undefined): string | null {
  const v = (p ?? '').trim();
  if (!v) return null;
  if (v.length > RECORD_LIMITS.projectMax) throw new RecordError(`Project must be at most ${RECORD_LIMITS.projectMax} characters`);
  return v;
}

/**
 * Source times are stored as UTC instants in nowIso()'s form (2026-10-22T12:00:00.000Z), so
 * ordering them as text is ordering them in time, offsets included.
 */
export function toInstant(s: string | null | undefined, digits: 3 | 9 = 3): string | null {
  if (s === null || s === undefined || s === '') return null;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw new RecordError('Invalid date');
  if (digits === 3) return d.toISOString();
  // Date keeps milliseconds only; a finer fraction (the collector sends file times to 100 ns) is
  // kept from the input. Offsets never touch the fraction. Always exactly `digits` fraction digits,
  // so values of one column sort as text in time order.
  // Its separator in either case or a space, as Date reads it (QC402-5: a lowercase t lost the fraction).
  const frac = (/[Tt ]\d{2}:\d{2}:\d{2}[.,](\d+)/.exec(s)?.[1] ?? '').padEnd(digits, '0').slice(0, digits);
  return `${d.toISOString().slice(0, 19)}.${frac}Z`;
}

/** Source modification times: nanosecond width, since they order versions (see ingestSourceItem). */
const toVersionTime = (s: string | null | undefined) => toInstant(s, 9);

/** Sort key for toInstant() values: fractions padded to nanoseconds, so .123Z < .1234Z. */
export function instantKey(t: string): string {
  return t.replace(/\.(\d{1,9})Z$/, (_m, f: string) => `.${f.padEnd(9, '0')}Z`);
}

/**
 * Text as stored: without NUL characters (U+0000). SQLite's text functions stop at the first one (length, substr), so
 * anything after it would vanish from work inputs, length checks and previews while still stored. Every write of a
 * record's title or text goes through here (migration 156 repaired those already stored).
 */
export function withoutNul(s: string): string {
  return s.includes('\u0000') ? s.replace(/\u0000/g, '') : s;
}

function checkText(title: string, body: string): void {
  if (!title.trim() || title.length > RECORD_LIMITS.titleMax) throw new RecordError(`Title must be 1-${RECORD_LIMITS.titleMax} characters`);
  if (body.length > RECORD_LIMITS.bodyMax) throw new RecordError(`Body must be at most ${RECORD_LIMITS.bodyMax} characters`);
}

function insertRevision(
  db: DB,
  r: {
    recordId: string;
    seq: number;
    title: string;
    bodyMd: string;
    originalSha256: string | null;
    originKind: OriginKind;
    actor: string;
    note?: string | null;
    applied?: boolean;
    sourceModifiedAt?: string | null;
  },
): string {
  r = { ...r, title: withoutNul(r.title), bodyMd: withoutNul(r.bodyMd) };
  const id = newId('rev');
  db.prepare(
    `INSERT INTO revisions (id, record_id, seq, title, body_md, body_sha256, original_sha256, origin_kind, actor, note, applied, source_modified_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    r.recordId,
    r.seq,
    r.title,
    r.bodyMd,
    sha256hex(r.bodyMd),
    r.originalSha256,
    r.originKind,
    r.actor,
    r.note ?? null,
    r.applied === false ? 0 : 1,
    toVersionTime(r.sourceModifiedAt),
    nowIso(),
  );
  return id;
}

function writeTags(db: DB, recordId: string, tags: string[], origin: string): void {
  db.prepare('DELETE FROM record_tags WHERE record_id = ?').run(recordId);
  const ins = db.prepare('INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, ?, ?)');
  for (const t of tags) ins.run(recordId, t, origin, nowIso());
}

/**
 * Adds one tag to a record (no-op if present) and re-indexes it; true if the tag was added. The owner's own addition
 * makes a tag already there the owner's (unless a rule set it), as editing the record does, so a source can't take it
 * away again (calendar sharing removes only its own owner-only tag); and lifts an exclusion of it.
 */
export function addRecordTag(db: DB, recordId: string, tag: string, origin: 'source' | 'rule' | 'ai' | 'owner'): boolean {
  const t = normalizeTag(tag);
  if (!t) throw new RecordError('Invalid tag');
  return db.transaction(() => {
    // The same limit as everywhere a record's tags are set: a new tag beyond it is refused (one already there is fine).
    const has = db.prepare('SELECT 1 FROM record_tags WHERE record_id = ? AND tag = ?').get(recordId, t);
    if (!has && (db.prepare('SELECT COUNT(*) AS n FROM record_tags WHERE record_id = ?').get(recordId) as { n: number }).n >= RECORD_LIMITS.tagsMax) {
      throw new RecordError(`A record has at most ${RECORD_LIMITS.tagsMax} tags; remove one first.`);
    }
    if (origin === 'owner') {
      db.prepare('DELETE FROM record_tag_exclusions WHERE record_id = ? AND tag = ?').run(recordId, t);
      db.prepare("UPDATE record_tags SET origin = 'owner' WHERE record_id = ? AND tag = ? AND origin NOT IN ('rule', 'owner')").run(recordId, t);
    }
    const added = db.prepare('INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, ?, ?)').run(recordId, t, origin, nowIso()).changes > 0;
    if (added) {
      db.prepare('UPDATE records SET updated_at = ? WHERE id = ?').run(nowIso(), recordId);
      indexRecord(db, recordId);
    }
    return added;
  })();
}

/** Creates a record with its first revision and indexes it. */
export function insertRecord(db: DB, r: NewRecord): string {
  r = { ...r, title: withoutNul(r.title), bodyMd: withoutNul(r.bodyMd) };
  checkText(r.title, r.bodyMd);
  // A new source record gets its source's defaults (sources.ts: the Sources screen): a project when it
  // came with none, tags and a privacy tag, and a review state.
  const rule = r.kind === 'source' && !r.isFixture ? sourceRule(db, r.source) : null;
  // The rule's tags are the rule's even when the item brings the same one, so a later source update (or a
  // calendar's sharing change) that drops the item's tags never drops what the rule requires.
  const ruled = rule ? normalizeTags(ruleTags(rule)) : [];
  const tags = normalizeTags(r.tags ?? []).filter((t) => !ruled.includes(t));
  const reviewState = r.reviewState ?? (rule?.review === 'confirmed' ? 'confirmed' : undefined);
  const id = newId('rec');
  const now = nowIso();
  return db.transaction(() => {
    // Arriving names go through the owner's project aliases (projects.ts).
    // The source's default applies only when no project came with it: a name the owner moved to no project stays there.
    const supplied = normalizeProject(r.project ?? null);
    const project = supplied ? canonicalProject(db, supplied) : canonicalProject(db, normalizeProject(rule?.default_project ?? null));
    db.prepare(
      `INSERT INTO records (id, kind, type, title, project, source_project, source, source_ref, original_sha256, body_md, body_sha256,
         origin_kind, origin_principal_id, review_state, is_fixture, source_created_at, source_modified_at, observed_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      r.kind,
      r.type.slice(0, RECORD_LIMITS.typeMax),
      r.title.trim(),
      project,
      // What the source itself said (none, when the rule's default was applied): a later observation with
      // no project then leaves the default in place, as an owner's choice is (applySourceProject).
      r.kind === 'source' && supplied ? project : null,
      r.source,
      r.sourceRef ?? null,
      r.originalSha256 ?? null,
      r.bodyMd,
      sha256hex(r.bodyMd),
      r.originKind,
      r.originPrincipalId ?? null,
      reviewState ?? 'unreviewed',
      r.isFixture ? 1 : 0,
      toInstant(r.sourceCreatedAt),
      toVersionTime(r.sourceModifiedAt),
      r.observedAt ?? now,
      now,
      now,
    );
    const revId = insertRevision(db, {
      recordId: id,
      seq: 1,
      title: r.title.trim(),
      bodyMd: r.bodyMd,
      originalSha256: r.originalSha256 ?? null,
      originKind: r.originKind,
      actor: r.actor ?? r.originPrincipalId ?? r.originKind,
      note: r.note?.slice(0, 500) ?? null,
      sourceModifiedAt: r.sourceModifiedAt ?? null,
    });
    db.prepare('UPDATE records SET current_revision_id = ? WHERE id = ?').run(revId, id);
    if (tags.length) writeTags(db, id, tags, r.tagOrigin ?? (r.originKind === 'owner' ? 'owner' : 'source'));
    const addRuled = db.prepare("INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, 'rule', ?)");
    for (const t of ruled) addRuled.run(id, t, now);
    // Every new record, however it came (a memory saved or imported, an upload, a note, a result): see privateToolRule.
    privateToolRule(db, id, `${r.title}\n${r.bodyMd}`);
    indexRecord(db, id);
    return id;
  })();
}

export interface SourceItem {
  source: string;
  sourceRef: string;
  type: string;
  title: string;
  bodyMd: string;
  project?: string | null;
  originalSha256?: string | null;
  tags?: string[];
  sourceCreatedAt?: string | null;
  sourceModifiedAt?: string | null;
  observedAt?: string | null;
  isFixture?: boolean;
  /**
   * The source's text with only a status changed (a Calendar event cancelled: Google sends no event text with it): it
   * shows nothing new of where the text came from, so it answers no legacy hold.
   */
  statusOnly?: boolean;
}

export type IngestOutcome =
  | { status: 'created'; recordId: string }
  | { status: 'updated'; recordId: string; revisionId: string }
  /** stale: an older version than the record already has (a delayed upload); its original covers nothing current. */
  | { status: 'unchanged'; recordId: string; stale?: boolean }
  /** The source changed, but the owner has edited this record; the new text is kept as an unapplied revision. */
  | { status: 'held'; recordId: string; revisionId: string };

/**
 * Accepts one item from a collector. Idempotent per (source, sourceRef): unchanged content is a no-op,
 * changed content becomes a new revision. Owner edits are never overwritten by a source update.
 */
export function ingestSourceItem(db: DB, given: SourceItem): IngestOutcome {
  // Every collected item, whichever source sent it (each redacts its title and text on its own): the two read together
  // too, so a credential begun in the title and ended in the text isn't kept (secrets.ts redactJoined).
  const joined = redactJoined(given.title, given.bodyMd);
  const input: SourceItem = joined.count ? { ...given, title: joined.title, bodyMd: joined.body } : given;
  // An observation sent lineage-incomplete (its reference list overflowed): recorded as a standing reason
  // (markLineageIncomplete), never as a source tag a later observation could take away.
  const incomplete = !!input.tags?.includes(LINEAGE_INCOMPLETE_TAG);
  const tags = input.tags?.filter((t) => t !== LINEAGE_INCOMPLETE_TAG);
  return db.transaction(() => {
    const out = ingestOne(db, { ...input, ...(tags ? { tags } : {}) });
    if (incomplete) markLineageIncomplete(db, out.recordId, 'overflow');
    else if (!(out.status === 'unchanged' && out.stale)) {
      // A complete current observation: what it names is all in its text, and is kept as dependencies of the
      // record whatever it shows (held behind an owner edit, or unchanged), add-only. A legacy reason is answered only
      // while the record shows this source's text: text kept behind an owner edit was written from an earlier version,
      // whose provenance this observation doesn't recover, so it stays held.
      const named = recordIdsIn(`${input.title}\n${input.bodyMd}`);
      citeIds(db, out.recordId, named);
      // Dated too, unchanged observations included (ingestOne returns those before syncCitations).
      holdOlderCitations(db, out.recordId, null, named);
      const released =
        !input.statusOnly &&
        out.status !== 'held' &&
        db.prepare("DELETE FROM lineage_pending WHERE record_id = ? AND reason = 'legacy' AND sha256 = '' AND NOT EXISTS (SELECT 1 FROM records WHERE id = ? AND owner_override = 1)").run(out.recordId, out.recordId).changes > 0;
      // What was built on the record while it was held came from its earlier, unverified versions, whose provenance this
      // observation doesn't recover: each keeps a hold of its own (legacy, naming this record), released by no source.
      if (released) holdDescendants(db, out.recordId);
      liftLineageIfComplete(db, out.recordId);
    }
    // A collected session or an import that called a TensorBank tool whose answer isn't made of cited records (watched
    // questions, people, projects, connection status) may hold the owner's private context with nothing to bound it:
    // owner-only, as watch answers and briefings are.
    // The PC collector found such a call in the raw session (before any cut) and says so with the owner-only tag: kept as a
    // rule too, so a later version of the session can't drop it.
    privateToolRule(db, out.recordId, `${input.title}\n${input.bodyMd}`);
    if ((input.source === 'claude-code' || input.source === 'codex') && input.tags?.includes(OWNER_ONLY_TAG)) markPrivateContext(db, out.recordId);
    return out;
  })();
}

// Record ids and uncited tool calls in a text, in any spelling: textrefs.ts (shared with the migrations).
export { recordIdsIn, UNCITED_TOOLS } from './textrefs.js';

function ingestOne(db: DB, input: SourceItem): IngestOutcome {
  if (!input.sourceRef) throw new RecordError('sourceRef is required for source items');
  input = { ...input, title: withoutNul(input.title), bodyMd: withoutNul(input.bodyMd) };
  checkText(input.title, input.bodyMd);
  const item: SourceItem = { ...input, sourceCreatedAt: toInstant(input.sourceCreatedAt), sourceModifiedAt: toVersionTime(input.sourceModifiedAt) };
  return db.transaction((): IngestOutcome => {
    const existing = db.prepare("SELECT * FROM records WHERE source = ? AND source_ref = ? AND kind = 'source'").get(item.source, item.sourceRef) as
      | RecordRow
      | undefined;
    if (!existing) {
      const recordId = insertRecord(db, {
        kind: 'source',
        type: item.type,
        title: item.title,
        project: item.project ?? null,
        source: item.source,
        sourceRef: item.sourceRef,
        originalSha256: item.originalSha256 ?? null,
        bodyMd: item.bodyMd,
        originKind: 'source',
        actor: 'source',
        tags: item.tags ?? [],
        tagOrigin: 'source',
        sourceCreatedAt: item.sourceCreatedAt ?? null,
        sourceModifiedAt: item.sourceModifiedAt ?? null,
        observedAt: item.observedAt ?? null,
        isFixture: item.isFixture ?? false,
      });
      syncCitations(db, recordId, item.title, item.bodyMd);
      // An item the owner allowed back in (deletion.ts allowReimport) has now come back: no longer asked for.
      db.prepare('DELETE FROM reimport_allowed WHERE source = ? AND source_ref = ?').run(item.source, item.sourceRef);
      return { status: 'created', recordId };
    }

    // Deleted by the owner (or being deleted): its tombstone keeps the source from bringing it back (deletion.ts).
    if (existing.lifecycle_state === 'deleted' || existing.lifecycle_state === 'deletion_pending') return { status: 'unchanged', recordId: existing.id, stale: true };
    const observed = item.observedAt ?? nowIso();
    const latestSource = db
      .prepare("SELECT id, title, body_sha256, original_sha256, source_modified_at, applied FROM revisions WHERE record_id = ? AND origin_kind = 'source' ORDER BY seq DESC LIMIT 1")
      .get(existing.id) as { id: string; title: string; body_sha256: string; original_sha256: string | null; source_modified_at: string | null; applied: number } | undefined;
    // A delayed upload of an older version (overlapping collector runs) changes nothing: it must
    // not replace newer content or move the modification time back. Times are UTC instants, so
    // text order is time order.
    // The newest of every observation: the latest source revision (applied or held) and the
    // record itself, which unchanged uploads also advance.
    const newestKnown = [latestSource?.source_modified_at, existing.source_modified_at, (existing as RecordRow & { source_seen_modified_at?: string | null }).source_seen_modified_at]
      .filter((t): t is string => !!t)
      .map(instantKey)
      .sort()
      .at(-1);
    if (item.sourceModifiedAt && newestKnown && instantKey(item.sourceModifiedAt) < newestKnown) {
      return { status: 'unchanged', recordId: existing.id, stale: true };
    }
    const compareTo = latestSource ?? { title: existing.title, body_sha256: existing.body_sha256, original_sha256: existing.original_sha256 };
    const sameText = compareTo.body_sha256 === sha256hex(item.bodyMd) && compareTo.title === item.title.trim();
    // A new original with the same rendered text (e.g. a change past a truncation point) is still
    // a new source version: it gets a revision so the original stays traceable.
    const newOriginal = !!item.originalSha256 && item.originalSha256 !== compareTo.original_sha256;
    // The source's project (T3 Code moving a thread, a collector finding the repository): applied
    // unless the owner has moved the record, also when nothing else changed.
    if (item.project !== undefined) applySourceProject(db, existing, item.project);
    if (sameText && !newOriginal) {
      // The same source version seen again. The record's own modification time moves only while it shows that
      // version (no owner edit, the version applied): a held update sent again must not make the displayed text look
      // newer. Otherwise the time is kept on that source revision, which still guards against older uploads.
      // Every revision's own time stays as it was (as-of search goes by it); the newest reported time is kept on the
      // record (source_seen_modified_at) to refuse older uploads.
      const shows = existing.owner_override !== 1 && (!latestSource || latestSource.applied === 1);
      db.prepare(
        'UPDATE records SET observed_at = ?, source_modified_at = CASE WHEN ? THEN COALESCE(?, source_modified_at) ELSE source_modified_at END, source_seen_modified_at = COALESCE(?, source_seen_modified_at) WHERE id = ?',
      ).run(observed, shows ? 1 : 0, item.sourceModifiedAt ?? null, item.sourceModifiedAt ?? null, existing.id);
      // Source tags apply only while the record shows the source's text. After an owner edit, the
      // text shown is the owner's, and a source version's tags (compared here against a held,
      // unapplied revision when one exists) must not change who may read it.
      if (item.tags && existing.owner_override !== 1 && replaceSourceTags(db, existing.id, item.tags)) indexRecord(db, existing.id);
      return { status: 'unchanged', recordId: existing.id };
    }

    const held = existing.owner_override === 1;
    const revisionId = insertRevision(db, {
      recordId: existing.id,
      seq: existing.revision_count + 1,
      title: item.title.trim(),
      bodyMd: item.bodyMd,
      originalSha256: item.originalSha256 ?? null,
      originKind: 'source',
      actor: 'source',
      note: held ? 'Source changed after an owner edit; not applied' : sameText ? 'Original updated; text unchanged' : null,
      applied: !held,
      sourceModifiedAt: item.sourceModifiedAt ?? null,
    });
    if (held) {
      db.prepare('UPDATE records SET revision_count = revision_count + 1, observed_at = ?, updated_at = ? WHERE id = ?').run(observed, nowIso(), existing.id);
      return { status: 'held', recordId: existing.id, revisionId };
    }
    // New source content is no longer what the owner confirmed: confirmation goes back to review.
    // Disputes and rejections stand.
    db.prepare(
      `UPDATE records SET title = ?, body_md = ?, body_sha256 = ?, original_sha256 = COALESCE(?, original_sha256), current_revision_id = ?,
         revision_count = revision_count + 1, source_modified_at = COALESCE(?, source_modified_at), observed_at = ?,
         review_state = CASE WHEN ? = 0 AND review_state IN ('confirmed', 'suggested') THEN 'unreviewed' ELSE review_state END,
         verified_at = CASE WHEN ? = 0 THEN NULL ELSE verified_at END,
         processing_state = 'indexing', updated_at = ? WHERE id = ?`,
    ).run(
      item.title.trim(),
      item.bodyMd,
      sha256hex(item.bodyMd),
      item.originalSha256 ?? null,
      revisionId,
      item.sourceModifiedAt ?? null,
      observed,
      sameText ? 1 : 0,
      sameText ? 1 : 0,
      nowIso(),
      existing.id,
    );
    // New text took the confirmation back to review: in the review history too (as-of freshness never applies the
    // earlier text's confirmation to this text). Timed as the new version is, and never before the last decision
    // (at the same instant, the later row wins).
    if (!sameText && (existing.review_state === 'confirmed' || existing.review_state === 'suggested')) {
      const last = (db.prepare('SELECT MAX(at) AS at FROM review_events WHERE record_id = ?').get(existing.id) as { at: string | null }).at;
      const versionAt = item.sourceModifiedAt ?? nowIso();
      db.prepare("INSERT INTO review_events (record_id, state, at) VALUES (?, 'unreviewed', ?)").run(existing.id, last && last > versionAt ? last : versionAt);
    }
    if (item.tags) replaceSourceTags(db, existing.id, item.tags);
    syncCitations(db, existing.id, item.title, item.bodyMd);
    indexRecord(db, existing.id);
    return { status: 'updated', recordId: existing.id, revisionId };
  })();
}

/**
 * What a text names that bounds its record (syncCitations): the record ids it holds and any uncited TensorBank tool
 * it calls, alone, in any spelling (textrefs.ts). For a source whose stored body is rendered from more than it keeps
 * (a calendar event's description, every part of a mail thread), scanned part by part without holding the parts.
 */
export function provenanceOf(text: string): string {
  return [...recordIdsIn(text), ...uncitedToolsIn(text)].join(' ');
}

/** Citations ([rec_…]) in a text that aren't among the given records (a work item's inputs). */
export function citationsOutside(text: string, allowed: { has(id: string): boolean }): string[] {
  return [...new Set([...text.matchAll(CITATION_ID_RE)].map((m) => m[1]!))].filter((c) => !allowed.has(c));
}

/** The existing records a text cites inline ([rec_…]), without self. */
export function citedRecordIds(db: DB, text: string, self?: string): string[] {
  // Bare ids count as well as [rec_…] (a pasted fetch result names its record as "id": "rec_…").
  const exists = db.prepare('SELECT 1 FROM records WHERE id = ?');
  return recordIdsIn(text).filter((c) => c !== self && exists.get(c));
}

/**
 * A record's inline citations of other records ([rec_…], as in an imported ChatGPT conversation or a
 * transcript quoting TensorBank): stored as cites edges, they make it readable only where each cited
 * record is (agents.ts withLineage) and stale or blocked when one changes or goes. Ids that name no
 * record are skipped. Add-only: a citation the text no longer has
 * stays (whatever was written from the earlier text, such as a summary, still holds what it said).
 */
export function syncCitations(db: DB, id: string, title: string, body: string, by: EdgeBy = TEXT_CITES): void {
  // Bare ids count too: a TensorBank fetch result copied into a transcript names its record as JSON
  // ("id": "rec_…"), and the text it carries is that record's.
  const ids = recordIdsIn(`${title}\n${body}`);
  citeIds(db, id, ids, by);
  // A record that began before something it cites was released from a hold may quote its unverified text: held.
  holdOlderCitations(db, id, null, ids);
  privateToolRule(db, id, `${title}\n${body}`);
}

/**
 * A text that holds what a TensorBank tool answered without citing records (watched questions, people, projects,
 * connection status, a bot's index, work: UNCITED_TOOLS) makes its record owner-only, a rule (markOwnerOnly), whatever way
 * the record came in: collected, uploaded, imported, saved as a memory or written. Checked on every write of its text.
 */
export function privateToolRule(db: DB, id: string, text: string): void {
  if (callsUncitedTool(text)) markPrivateContext(db, id);
}

/** Records whose text holds the owner's private context, bounded by no citation (see agents.ts limitsSql). */
export const PRIVATE_CONTEXT_TAG = 'uncited-private';

/**
 * Owner-only (no bot reads it) and private context: an app the owner limited reads it neither (its limits can't be checked
 * against what the text holds), nor anything built on it. Both are rules: no source can take them away.
 */
export function markPrivateContext(db: DB, id: string): void {
  markOwnerOnly(db, id);
  const changed = db.prepare(
    "INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, 'rule', ?) ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule' WHERE record_tags.origin = 'source'",
  ).run(id, PRIVATE_CONTEXT_TAG, nowIso()).changes > 0;
  if (changed) bumpVersion(db, id);
}

/**
 * A protective tag was added (or became a rule): the record's version moves, so an editor opened before can't save a tag
 * list without it over this (ownerEditRecord checks updated_at).
 */
function bumpVersion(db: DB, id: string): void {
  db.prepare('UPDATE records SET updated_at = ? WHERE id = ?').run(nowIso(), id);
}

/**
 * The records a text names become dependencies of id (cites, add-only). One that doesn't exist (gone before this
 * arrived, or from a backup restored to before it) can't say who may read what was copied from it: a source record
 * naming one is lineage-incomplete ('unresolved', LINEAGE_INCOMPLETE_TAG) until it exists (resolveUnresolved).
 * Returns how many edges were added.
 */
/** A citation found in a record's own text: the text states it. */
const TEXT_CITES: EdgeBy = { origin: 'source' };

export function citeIds(db: DB, id: string, ids: Iterable<string>, by: EdgeBy = TEXT_CITES): number {
  // A deleted record (or one being deleted) holds nothing, so depends on nothing.
  if (db.prepare("SELECT 1 FROM records WHERE id = ? AND lifecycle_state IN ('deleted', 'deletion_pending')").get(id)) return 0;
  const exists = db.prepare('SELECT 1 FROM records WHERE id = ?');
  const has = db.prepare("SELECT 1 FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'");
  let added = 0;
  for (const c of new Set(ids)) {
    if (c === id) continue;
    if (exists.get(c)) {
      if (!has.get(id, c)) (addEdge(db, id, c, 'cites', by), added++);
    } else markLineageIncomplete(db, id, 'unresolved', c); // any record (a note, an edited result): kept from apps until it's there
  }
  return added;
}

/**
 * Who a citation found later in a record's text is asserted by: the owner for the owner's own record, the bot or app for
 * a memory it saved, else the text (as migrations 148-150 read stored ones).
 */
function citedBy(db: DB, recordId: string): EdgeBy {
  const r = db.prepare('SELECT origin_kind, origin_principal_id FROM records WHERE id = ?').get(recordId) as { origin_kind: string; origin_principal_id: string | null } | undefined;
  if (r?.origin_kind === 'owner') return { origin: 'owner' };
  if ((r?.origin_kind === 'ai' || r?.origin_kind === 'agent') && r.origin_principal_id) return { origin: r.origin_kind, principalId: r.origin_principal_id };
  return TEXT_CITES;
}

/** References that now resolve (the record exists): made dependencies, and their reasons cleared. */
export function resolveUnresolved(db: DB): number {
  let n = 0;
  for (const r of db.prepare("SELECT p.record_id, p.sha256 AS ref FROM lineage_pending p JOIN records x ON x.id = p.sha256 WHERE p.reason = 'unresolved'").all() as { record_id: string; ref: string }[]) {
    db.transaction(() => {
      if (!db.prepare("SELECT 1 FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'").get(r.record_id, r.ref)) addEdge(db, r.record_id, r.ref, 'cites', citedBy(db, r.record_id));
      db.prepare("DELETE FROM lineage_pending WHERE record_id = ? AND reason = 'unresolved' AND sha256 = ?").run(r.record_id, r.ref);
      liftLineageIfComplete(db, r.record_id);
    })();
    n++;
  }
  return n;
}

/**
 * Records the project a source now gives a record and, while the owner hasn't moved the record to
 * another project (its project is still the source's last one), moves it there. Returns whether
 * the record's project changed.
 */
function applySourceProject(db: DB, existing: RecordRow, project: string | null): boolean {
  // After an owner edit the record shows the owner's text: a source must not move that text into
  // another project (who may read it changes with the project). The source gives its project again
  // on later syncs, once the owner's edit is resolved.
  if (existing.owner_override === 1) return false;
  if (existing.lifecycle_state === 'deleted' || existing.lifecycle_state === 'deletion_pending') return false;
  const next = canonicalProject(db, normalizeProject(project));
  // A record from before source projects were tracked (migration 27): what its source said is
  // unknown, so its project may be the owner's choice. The source's project is learned, nothing
  // moves, and a project that differs from it is kept as the owner's.
  if (existing.source_project_known === 0) {
    db.prepare('UPDATE records SET source_project = ?, source_project_known = 1, project_owner_set = CASE WHEN COALESCE(project, \'\') <> COALESCE(?, \'\') THEN 1 ELSE project_owner_set END WHERE id = ?').run(next, next, existing.id);
    return false;
  }
  const prev = existing.source_project ?? null;
  if (next === prev) return false;
  // The owner chose the project (an edit, recorded explicitly): sources never move it.
  const ownerMoved = existing.project_owner_set === 1 || (existing.project ?? null) !== prev;
  if (ownerMoved) {
    db.prepare('UPDATE records SET source_project = ?, project_owner_set = 1 WHERE id = ?').run(next, existing.id);
    return false;
  }
  db.prepare('UPDATE records SET source_project = ?, project = ?, updated_at = ? WHERE id = ?').run(next, next, nowIso(), existing.id);
  return true;
}

/**
 * A source's project for a record whose content hasn't changed (a Drive folder given another
 * project): the same rule as an upload's, so the owner's own choice is never overridden.
 */
export function applySourceProjectTo(db: DB, recordId: string, project: string | null): boolean {
  const existing = getRecord(db, recordId);
  // A deleted record (or one being deleted) keeps no project: a sync seeing its file again never gives it one back.
  if (!existing || existing.kind !== 'source' || existing.lifecycle_state === 'deleted' || existing.lifecycle_state === 'deletion_pending') return false;
  return applySourceProject(db, existing, project);
}

/**
 * Replaces a record's source tags (owner-assigned tags are kept, and tags the owner removed stay
 * removed). Returns whether anything changed.
 */
function replaceSourceTags(db: DB, recordId: string, tags: string[]): boolean {
  const excluded = new Set((db.prepare('SELECT tag FROM record_tag_exclusions WHERE record_id = ?').all(recordId) as { tag: string }[]).map((t) => t.tag));
  const next = normalizeTags(tags).filter((t) => !excluded.has(t));
  const current = (db.prepare("SELECT tag FROM record_tags WHERE record_id = ? AND origin = 'source' ORDER BY tag").all(recordId) as { tag: string }[]).map((t) => t.tag);
  if (current.join('\n') === next.join('\n')) return false;
  db.prepare("DELETE FROM record_tags WHERE record_id = ? AND origin = 'source'").run(recordId);
  const ins = db.prepare("INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, 'source', ?)");
  for (const t of next) ins.run(recordId, t, nowIso());
  db.prepare('UPDATE records SET updated_at = ? WHERE id = ?').run(nowIso(), recordId);
  return true;
}

export interface OwnerEdit {
  title?: string;
  bodyMd?: string;
  project?: string | null;
  /** The project was chosen as such (a bulk move, an accepted proposal): recorded as the owner's even if unchanged. */
  projectChosen?: boolean;
  type?: string;
  tags?: string[];
  note?: string | null;
  /** The revision the editor started from; if the record has moved on since, the edit is refused. */
  expectedRevisionId?: string | null;
  /** The record's updated_at when the editor loaded it; covers metadata-only changes too. */
  expectedUpdatedAt?: string | null;
}


/** An owner's edit of a record's text, as it was and is now (lessons.ts: a correction of what AI or a bot wrote). */
export interface OwnerTextEdit {
  id: string;
  origin_kind: string;
  origin_principal_id: string | null;
  project: string | null;
  before: { title: string; body: string };
  after: { title: string; body: string };
}
/** Called inside ownerEditRecord's transaction after the owner changed a record's text. */
const editListeners: ((db: DB, e: OwnerTextEdit) => void)[] = [];
export function onOwnerTextEdit(fn: (db: DB, e: OwnerTextEdit) => void): void {
  if (!editListeners.includes(fn)) editListeners.push(fn);
}
/** An owner correction. Text changes become a revision and protect the record from source overwrites. */
export function ownerEditRecord(db: DB, id: string, edit: OwnerEdit): RecordRow {
  return db.transaction(() => {
    const r = getRecord(db, id);
    if (!r) throw new RecordError('Record not found', 'not_found');
    if (r.lifecycle_state === 'deleted' || r.lifecycle_state === 'deletion_pending') throw new RecordError('Record is being deleted', 'conflict');
    // The tags as the owner saw them: only those they left out of their list are removed (a rule this edit's own text sets,
    // owner-only for a pasted private tool answer, say, wasn't in front of them and stays).
    const tagsBefore = getTags(db, id).map((t) => t.tag);
    if ((edit.expectedRevisionId && edit.expectedRevisionId !== r.current_revision_id) || (edit.expectedUpdatedAt && edit.expectedUpdatedAt !== r.updated_at)) {
      throw new RecordError('This record changed after you opened it. Reload it, then make your edit again.', 'conflict');
    }
    const title = edit.title !== undefined ? withoutNul(edit.title).trim() : r.title;
    const body = edit.bodyMd !== undefined ? withoutNul(edit.bodyMd) : r.body_md;
    checkText(title, body);
    const textChanged = title !== r.title || sha256hex(body) !== r.body_sha256;
    const now = nowIso();
    if (textChanged) {
      // The title and text as they will be stored, read together (an edit to one alone joins the other as it is): a name
      // in one and its value in the other is a credential, refused as one in either is.
      // And with the model names its results were recorded under (enrichments, shown with the record): an edit can't
      // complete a credential one of them begins (QC366-1).
      const models = (db.prepare('SELECT DISTINCT model_reported AS m FROM enrichments WHERE record_id = ? AND model_reported IS NOT NULL').all(id) as { m: string }[]).map((x) => x.m);
      // (Each model with the title and text together: a credential across all three, QC367-1.)
      const found = [...new Set([...findSecrets(`${title}\n${body}`), ...models.flatMap((m) => findSecretsAcross([title, m, body]))])];
      if (found.length) throw new RecordError(`The record would contain ${found.join(' and ')}. Remove it and save again.`);
      const revId = insertRevision(db, {
        recordId: id,
        seq: r.revision_count + 1,
        title,
        bodyMd: body,
        originalSha256: r.original_sha256,
        originKind: 'owner',
        actor: 'owner',
        note: edit.note?.trim().slice(0, 500) || null,
      });
      db.prepare(
        `UPDATE records SET title = ?, body_md = ?, body_sha256 = ?, current_revision_id = ?, revision_count = revision_count + 1,
           owner_override = 1, updated_at = ? WHERE id = ?`,
      ).run(title, body, sha256hex(body), revId, now, id);
      // What the owner's text cites bounds who may read it, as for every other record (and is theirs to say).
      syncCitations(db, id, title, body, { origin: 'owner' });
      for (const fn of editListeners) fn(db, { id, origin_kind: r.origin_kind, origin_principal_id: r.origin_principal_id ?? null, project: r.project, before: { title: r.title, body: r.body_md }, after: { title, body } });
    }
    // The owner's project choice: recorded, so a source never moves the record again. A change, or an explicit choice of
    // the project it is already in (a bulk move, an accepted proposal: QC333-2); not the editor's unchanged field.
    if (edit.project !== undefined && (edit.projectChosen || normalizeProject(edit.project) !== (r.project ?? null))) {
      const project = normalizeProject(edit.project);
      db.prepare('UPDATE records SET project = ?, project_owner_set = 1, updated_at = ? WHERE id = ?').run(project, now, id);
      // A project the owner chose is decided: never asked about as a source's new name (projects.ts newProjectNames, QC332-3).
      if (project) db.prepare("INSERT OR IGNORE INTO project_reviews (name_folded, name, decision, decided_at) VALUES (?, ?, 'kept', ?)").run(foldCase(project), project, now);
    }
    if (edit.type !== undefined) {
      const type = edit.type.trim().slice(0, RECORD_LIMITS.typeMax);
      if (!type) throw new RecordError('Type cannot be empty');
      db.prepare('UPDATE records SET type = ?, updated_at = ? WHERE id = ?').run(type, now, id);
    }
    if (edit.tags !== undefined) {
      const next = normalizeTags(edit.tags);
      // Tags the owner removes are remembered so a later source update can't restore them (a
      // restored tag could also restore a bot's access through an allow rule); re-adding one lifts that.
      const removed = tagsBefore.filter((t) => !next.includes(t));
      const exclude = db.prepare('INSERT OR IGNORE INTO record_tag_exclusions (record_id, tag, created_at) VALUES (?, ?, ?)');
      for (const t of removed) exclude.run(id, t, now);
      const lift = db.prepare('DELETE FROM record_tag_exclusions WHERE record_id = ? AND tag = ?');
      for (const t of next) lift.run(id, t);
      // Tags kept become the owner's (a source update can't drop them), except those a rule set (a
      // retention rule's `retired` stays the rule's, so Restore can undo it).
      const drop = db.prepare('DELETE FROM record_tags WHERE record_id = ? AND tag = ?');
      for (const t of removed) drop.run(id, t);
      const keep = db.prepare("UPDATE record_tags SET origin = 'owner' WHERE record_id = ? AND tag = ? AND origin <> 'rule'");
      const add = db.prepare("INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, 'owner', ?)");
      for (const t of next) (keep.run(id, t), add.run(id, t, now));
      db.prepare('UPDATE records SET updated_at = ? WHERE id = ?').run(now, id);
    }
    // The record as it now stands, every field together (an edit to its project, type or tags alone joins its text as
    // it is: a name ending the text and its value in a label is a credential, QC415-1). Refused, undoing the edit.
    if (textChanged || edit.project !== undefined || edit.type !== undefined || edit.tags !== undefined) refuseRecordCredential(db, id);
    if (textChanged || edit.tags !== undefined) indexRecord(db, id);
    return getRecord(db, id)!;
  })();
}

/**
 * Refuses (throws, so the caller's transaction is undone) a record whose title, text, project, type and tags together
 * hold a credential. A check too large to finish is refused too.
 */
export function refuseRecordCredential(db: DB, id: string): void {
  const r = getRecord(db, id);
  if (!r) return;
  let found: string[];
  // With the model names its results were recorded under (enrichments, shown with it: QC416-2).
  const models = (db.prepare('SELECT DISTINCT model_reported AS m FROM enrichments WHERE record_id = ? AND model_reported IS NOT NULL').all(id) as { m: string }[]).map((x) => x.m);
  try {
    found = findSecretsAcross([r.title, r.body_md, r.project, r.type, ...getTags(db, id).map((t) => t.tag), ...models]);
  } catch (err) {
    if (err instanceof TooManyToCheck) throw new RecordError('This record has too many labels to check together; remove some and save again.');
    throw err;
  }
  if (found.length) throw new RecordError(`The record would contain ${found.join(' and ')} across its text and labels. Remove it and save again.`);
}

/**
 * A connection's new version of a memory it saved (memory.ts updateMemory, which checks who may): a revision as a
 * source update is, taking a confirmation back to review (in the history too). Not over an owner edit: the owner's text
 * stands. Its own transaction (a savepoint inside the caller's): a refusal undoes everything it changed, even when the
 * caller catches the error and carries on (QC417-1).
 */
export function appReviseRecord(db: DB, id: string, rev: { title: string; bodyMd: string; originKind: 'agent' | 'ai'; actor: string; note: string }): string {
  return db.transaction(() => reviseAsApp(db, id, rev))();
}

function reviseAsApp(db: DB, id: string, rev: { title: string; bodyMd: string; originKind: 'agent' | 'ai'; actor: string; note: string }): string {
  const r = getRecord(db, id);
  if (!r) throw new RecordError('Record not found', 'not_found');
  if (r.owner_override === 1) throw new RecordError('The owner has edited this record, so it keeps their text; save a new memory instead.', 'conflict');
  rev = { ...rev, title: withoutNul(rev.title), bodyMd: withoutNul(rev.bodyMd) };
  checkText(rev.title, rev.bodyMd);
  const now = nowIso();
  const revId = insertRevision(db, { recordId: id, seq: r.revision_count + 1, title: rev.title, bodyMd: rev.bodyMd, originalSha256: r.original_sha256, originKind: rev.originKind, actor: rev.actor, note: rev.note.slice(0, 500) });
  db.prepare(
    `UPDATE records SET title = ?, body_md = ?, body_sha256 = ?, current_revision_id = ?, revision_count = revision_count + 1,
       review_state = CASE WHEN review_state IN ('confirmed', 'suggested') THEN 'unreviewed' ELSE review_state END, verified_at = NULL,
       processing_state = 'indexing', updated_at = ? WHERE id = ?`,
  ).run(rev.title, rev.bodyMd, sha256hex(rev.bodyMd), revId, now, id);
  if (r.review_state === 'confirmed' || r.review_state === 'suggested') {
    const last = (db.prepare('SELECT MAX(at) AS at FROM review_events WHERE record_id = ?').get(id) as { at: string | null }).at;
    db.prepare("INSERT INTO review_events (record_id, state, at) VALUES (?, 'unreviewed', ?)").run(id, last && last > now ? last : now);
  }
  // The record as it now stands, its labels with the new text (QC416-1): refused, undoing this transaction.
  refuseRecordCredential(db, id);
  // What its new text cites is the connection's own assertion, as in the memory it first saved.
  syncCitations(db, id, rev.title, rev.bodyMd, { origin: rev.originKind, principalId: rev.actor });
  indexRecord(db, id);
  return revId;
}

/** Called inside setReviewState's transaction after a record's review state changes (digests.ts: a brief accepted or rejected). */
const reviewListeners: ((db: DB, id: string, state: ReviewState) => void)[] = [];
export function onReviewState(fn: (db: DB, id: string, state: ReviewState) => void): void {
  if (!reviewListeners.includes(fn)) reviewListeners.push(fn);
}

/**
 * Sets a record's review state, with its history (one immediate transaction: no source update can come between).
 * expectedRevisionId: the version the owner was looking at; if the record has moved on since, nothing changes (a
 * confirmation must be of the text that was read).
 */
export function setReviewState(db: DB, id: string, state: ReviewState, expectedRevisionId?: string | null): RecordRow {
  return db
    .transaction(() => {
      const now = nowIso();
      const rec = getRecord(db, id);
      if (!rec || rec.lifecycle_state === 'deleted' || rec.lifecycle_state === 'deletion_pending') throw new RecordError('Record not found', 'not_found');
      if (expectedRevisionId !== undefined && expectedRevisionId !== null && rec.current_revision_id !== expectedRevisionId) {
        throw new RecordError('This record has new text since you opened it; look at it again.', 'conflict');
      }
      db.prepare(`UPDATE records SET review_state = ?, verified_at = CASE WHEN ? = 'confirmed' THEN ? ELSE verified_at END, updated_at = ? WHERE id = ?`).run(state, state, now, now, id);
      // Kept as history: as-of freshness counts the review state of that date (search.ts), a later re-confirmation or
      // change never rewriting it.
      db.prepare('INSERT INTO review_events (record_id, state, at) VALUES (?, ?, ?)').run(id, state, now);
      for (const fn of reviewListeners) fn(db, id, state);
      return getRecord(db, id)!;
    })
    .immediate();
}

/**
 * Removes one tag from a record as the owner (and keeps a source or rule from adding it back): every other tag stays
 * as it is, with its origin. One transaction, re-indexed. Returns whether the record had it.
 */
export function removeRecordTag(db: DB, id: string, tag: string): boolean {
  const t = normalizeTag(tag);
  if (!t) throw new RecordError('Invalid tag');
  return db.transaction(() => {
    const had = db.prepare('DELETE FROM record_tags WHERE record_id = ? AND tag = ?').run(id, t).changes > 0;
    if (!had) return false;
    db.prepare('INSERT OR IGNORE INTO record_tag_exclusions (record_id, tag, created_at) VALUES (?, ?, ?)').run(id, t, nowIso());
    db.prepare('UPDATE records SET updated_at = ? WHERE id = ?').run(nowIso(), id);
    indexRecord(db, id);
    return true;
  })();
}

export function setLifecycle(db: DB, id: string, state: 'active' | 'archived'): RecordRow {
  const r = getRecord(db, id);
  if (!r) throw new RecordError('Record not found', 'not_found');
  if (r.lifecycle_state === 'deleted' || r.lifecycle_state === 'deletion_pending') throw new RecordError('Record is being deleted', 'conflict');
  // Only active ↔ archived: a superseded record stays superseded (it has a replacement), whatever is selected.
  const from = state === 'archived' ? 'active' : 'archived';
  if (r.lifecycle_state === state) return r;
  if (!db.prepare('UPDATE records SET lifecycle_state = ?, updated_at = ? WHERE id = ? AND lifecycle_state = ?').run(state, nowIso(), id, from).changes) {
    throw new RecordError(r.lifecycle_state === 'superseded' ? 'This record was replaced by another; it stays superseded.' : `This record is ${r.lifecycle_state}.`, 'conflict');
  }
  return getRecord(db, id)!;
}

export function setPinned(db: DB, id: string, pinned: boolean): RecordRow {
  if (!db.prepare("UPDATE records SET pinned = ?, updated_at = ? WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')").run(pinned ? 1 : 0, nowIso(), id).changes) {
    throw new RecordError('Record not found', 'not_found');
  }
  return getRecord(db, id)!;
}

/** Marks `oldId` superseded by `newId`; both stay readable and linked. */
export function supersedeRecord(db: DB, oldId: string, newId_: string, by: EdgeBy = { origin: 'owner' }): void {
  if (oldId === newId_) throw new RecordError('A record cannot supersede itself');
  db.transaction(() => {
    const replacement = getRecord(db, newId_);
    if (!getRecord(db, oldId) || !replacement) throw new RecordError('Record not found', 'not_found');
    // Only a current record can replace another (an archived or superseded one would leave neither current).
    if (replacement.lifecycle_state !== 'active') throw new RecordError('Only an active record can replace another.', 'conflict');
    confirmEdge(db, newId_, oldId, 'supersedes', by);
    db.prepare("UPDATE records SET lifecycle_state = 'superseded', updated_at = ? WHERE id = ?").run(nowIso(), oldId);
  })();
}

/** A derived record that has been regenerated or re-reviewed is no longer stale. */
export function clearStale(db: DB, id: string): void {
  db.prepare('UPDATE records SET stale = 0 WHERE id = ?').run(id);
}

export function getRecord(db: DB, id: string): RecordRow | undefined {
  return db.prepare('SELECT * FROM records WHERE id = ?').get(id) as RecordRow | undefined;
}

export function getRecords(db: DB, ids: string[]): Map<string, RecordRow> {
  const out = new Map<string, RecordRow>();
  const stmt = db.prepare('SELECT * FROM records WHERE id = ?');
  for (const id of ids) {
    const row = stmt.get(id) as RecordRow | undefined;
    if (row) out.set(id, row);
  }
  return out;
}

export function getTags(db: DB, id: string): { tag: string; origin: string }[] {
  return db.prepare('SELECT tag, origin FROM record_tags WHERE record_id = ? ORDER BY tag').all(id) as { tag: string; origin: string }[];
}

/** Records only the owner's own apps may read (agents.ts agentEligibleSql), and so anything built on them. */
export const OWNER_ONLY_TAG = 'owner-only';

/** Marks a record owner-only: written from the owner's private context (watched questions, briefings). */
export function markOwnerOnly(db: DB, id: string): void {
  // A rule where a source had set it (a source's own tag goes when a later observation drops it; a rule never does). The
  // owner's own owner-only tag stays theirs.
  const changed = db.prepare(
    "INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, 'rule', ?) ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule' WHERE record_tags.origin = 'source'",
  ).run(id, OWNER_ONLY_TAG, nowIso()).changes > 0;
  if (changed) bumpVersion(db, id);
}

/**
 * Whether anything these records rest on is out of date: a record their cites/derived_from edges reach, followed on
 * through source records (a derived record's own staleness already sums up what it rests on, so the walk stops at it),
 * that is stale, or (with `since`) was updated after that time. `exclude`: records not to count (a digest part's own
 * record, whose change is the reason for asking). The runtime counterpart of the dependency triggers' propagation
 * (migrations.ts dependentsReached), for deciding at planning and submission whether a result is current (QC360-2,
 * QC360-3, CQ360-1). Each record is visited once (the UNION), so a chain of any length is followed and a cycle ends
 * (QC361-1).
 */
export function upstreamOutOfDate(db: DB, startIds: string[], opts: { since?: string | undefined; exclude?: string[] | undefined } = {}): boolean {
  if (!startIds.length) return false;
  return !!db
    .prepare(
      `WITH RECURSIVE reach(id) AS (
         SELECT e.dst_id FROM edges e WHERE e.src_id IN (SELECT value FROM json_each(?)) AND e.rel IN ('cites', 'derived_from')
         UNION
         SELECT e.dst_id FROM reach r JOIN records x ON x.id = r.id AND x.kind = 'source'
           JOIN edges e ON e.src_id = r.id AND e.rel IN ('cites', 'derived_from')
       )
       SELECT 1 FROM reach r JOIN records t ON t.id = r.id
        WHERE t.id NOT IN (SELECT value FROM json_each(?)) AND (t.stale = 1 OR (? IS NOT NULL AND t.updated_at > ?)) LIMIT 1`,
    )
    .get(JSON.stringify(startIds), JSON.stringify(opts.exclude ?? []), opts.since ?? null, opts.since ?? null);
}

/**
 * Stores a link between records, as the relation registry allows (relations.ts edgeRefusal; refused with a RecordError,
 * so the caller's transaction stores nothing), with who asserted it. Returns whether it was new.
 */
export function addEdge(db: DB, srcId: string, dstId: string, rel: Relation, by: EdgeBy): boolean {
  const why = edgeRefusal(db, srcId, dstId, rel);
  if (why === 'exists') return false;
  if (why) throw new RecordError(why, why === 'Both records must exist.' ? 'not_found' : 'conflict');
  const confidence = typeof by.confidence === 'number' && Number.isFinite(by.confidence) ? Math.min(1, Math.max(0, by.confidence)) : null;
  const evidence = by.evidence?.trim().slice(0, EDGE_LIMITS.evidenceMax) || null;
  if (evidence) refuseCredentials([evidence]);
  db.prepare('INSERT INTO edges (id, src_id, dst_id, rel, created_at, origin, principal_id, confidence, evidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    newId('edg'),
    srcId,
    dstId,
    rel,
    nowIso(),
    by.origin,
    by.principalId ?? null,
    confidence,
    evidence,
  );
  return true;
}

/**
 * A link someone vouches for (the owner accepting a proposal or making a replacement): stored if new; one already there
 * (either way round, for a symmetric relation) takes their provenance when it is stronger (the owner's over anyone's),
 * with who proposed it, how sure and why. A weaker assertion of an existing link never changes it.
 */
export function confirmEdge(db: DB, srcId: string, dstId: string, rel: Relation, by: EdgeBy): void {
  if (addEdge(db, srcId, dstId, rel, by) || by.origin !== 'owner') return;
  const evidence = by.evidence?.trim().slice(0, EDGE_LIMITS.evidenceMax) || null;
  if (evidence) refuseCredentials([evidence]);
  const confidence = typeof by.confidence === 'number' && Number.isFinite(by.confidence) ? Math.min(1, Math.max(0, by.confidence)) : null;
  const ends = RELATIONS[rel].symmetric ? '((src_id = @s AND dst_id = @d) OR (src_id = @d AND dst_id = @s))' : '(src_id = @s AND dst_id = @d)';
  db.prepare(
    `UPDATE edges SET origin = 'owner', principal_id = COALESCE(@p, principal_id), confidence = COALESCE(@c, confidence), evidence = COALESCE(@e, evidence)
     WHERE rel = @rel AND ${ends}`,
  ).run({ s: srcId, d: dstId, rel, p: by.principalId ?? null, c: confidence, e: evidence });
}

/**
 * TensorBank replacing its own result (a new digest, brief, briefing or reading of a record): the link is made where the
 * registry allows it and left out where it doesn't (the old one deleted, or being deleted, since), so the new result is
 * never lost for it. Returns whether it was made.
 */
export function supersedeLink(db: DB, newId_: string, oldId: string): boolean {
  if (edgeRefusal(db, newId_, oldId, 'supersedes')) return false;
  return addEdge(db, newId_, oldId, 'supersedes', { origin: 'system' });
}

/**
 * The records an original's text names become dependencies of its record; the pair is marked read.
 * `current`: this original came with the record's current observation (stored in the same transaction as
 * it), so it covers what that observation's reference list couldn't hold (see LINEAGE_INCOMPLETE_TAG).
 */
export function citeFromOriginalText(db: DB, recordId: string, sha: string, text: string, opts: { current?: boolean } = {}): number {
  let added = 0;
  db.transaction(() => {
    const ids = recordIdsIn(text);
    added = citeIds(db, recordId, ids);
    // Every citation in this original dates from the version the original came with, whether or not an edge (from text
    // or a newer original) already had it: a source record citing a collected record since before that record's newest
    // applied version may quote one whose references aren't established (migration 131's rule, wherever found): held.
    holdOlderCitations(db, recordId, sha, ids.filter((id) => id !== recordId));
    // The original is the session as it was, before any cut: a call to a tool whose answer isn't made of cited records
    // makes it owner-only even where the rendered body no longer shows the call.
    privateToolRule(db, recordId, text); // owner-only and private context, as for the record's own text
    db.prepare('INSERT OR IGNORE INTO original_citation_scans (record_id, sha256, scanned_at) VALUES (?, ?, ?)').run(recordId, sha, nowIso());
    db.prepare("DELETE FROM lineage_pending WHERE record_id = ? AND reason = 'unread' AND sha256 = ?").run(recordId, sha);
    if (opts.current) clearOverflow(db, recordId);
    liftLineageIfComplete(db, recordId);
  })();
  return added;
}

/**
 * For citations an original of `recordId` revealed: held (a legacy reason naming the cited record, answered by no
 * observation) where the citing record is a source, the cited one a collected source, and the original's version (the
 * earliest revision keeping it, or the record's creation) is older than the cited record's newest applied revision.
 */
export function holdOlderCitations(db: DB, recordId: string, sha: string | null, cited: string[]): void {
  cited = cited.filter((id) => id !== recordId);
  if (!cited.length) return;
  const own = db.prepare("SELECT kind, created_at, source_created_at, source_began_at FROM records WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')").get(recordId) as
    | { kind: string; created_at: string; source_created_at: string | null; source_began_at: string | null }
    | undefined;
  if (!own || own.kind !== 'source') return;
  // When what it quotes may have been written: as early as the record began at its source (a session uploaded late, or
  // read again, may hold text from its start), else as early as any version keeping this original was taken.
  // (Cited in its text or a collector's reference list, not an original: the record's own start and creation date it.)
  const kept = (sha
    ? db.prepare('SELECT MIN(MIN(created_at, COALESCE(source_modified_at, created_at))) AS t FROM revisions WHERE record_id = ? AND original_sha256 = ?').get(recordId, sha)
    : { t: null }) as { t: string | null };
  // (source_began_at: when it was written where that differs from its date, a Calendar event's creation.)
  const at = [own.source_began_at, own.source_created_at, kept.t, own.created_at].filter((t): t is string => !!t).sort()[0]!;
  // Held if a record it cites was released from a hold (its unverified versions became readable) after that: what it quotes
  // may be one of them. Releases before tracking began count as at that record's newest version then (migration 133).
  const releasedAfter = db.prepare('SELECT 1 FROM lineage_releases WHERE record_id = ? AND released_at > ? LIMIT 1');
  for (const id of cited) if (releasedAfter.get(id, at)) markLineageIncomplete(db, recordId, 'legacy', id);
}

/**
 * Holds every record built on `id` (through derived_from and cites edges, however far; each visited once): a 'legacy'
 * reason naming `id`, so no app or bot reads it (agents.ts). Called as `id` is released from a legacy hold, for what was
 * written from its unverified versions; a newer result is a new record, so the hold stays with the old ones.
 */
function holdDescendants(db: DB, id: string): void {
  // Remembered (lineage_releases): a citation of this record that turns up later (a delayed upload, an original read
  // again) from a version written before now may quote its unverified text too (holdOlderCitations).
  db.prepare('INSERT INTO lineage_releases (record_id, released_at) VALUES (?, ?)').run(id, nowIso());
  // A person's note or an edited commitment citing it (note_cites, cites) may quote its unverified text too: held, add-only
  // (people.ts and commitments.ts show a held one to the owner only).
  db.prepare('UPDATE entities SET note_held = 1 WHERE note_held = 0 AND EXISTS (SELECT 1 FROM json_each(entities.note_cites) j WHERE j.value = ?)').run(id);
  db.prepare('UPDATE commitments SET held = 1 WHERE held = 0 AND EXISTS (SELECT 1 FROM json_each(commitments.cites) j WHERE j.value = ?)').run(id);
  const rows = db
    .prepare(
      `WITH RECURSIVE d(id) AS (
         SELECT src_id FROM edges WHERE dst_id = ? AND rel IN ('derived_from', 'cites')
         UNION SELECT e.src_id FROM edges e JOIN d ON e.dst_id = d.id WHERE e.rel IN ('derived_from', 'cites')
       ) SELECT d.id FROM d JOIN records r ON r.id = d.id WHERE d.id <> ? AND r.lifecycle_state NOT IN ('deleted', 'deletion_pending')`,
    )
    .all(id, id) as { id: string }[];
  for (const r of rows) markLineageIncomplete(db, r.id, 'legacy', id);
}

/**
 * A record some of whose dependencies may be unrecorded. No app or bot reads it (agents.ts appBaseSql),
 * nor, through lineage, anything built on it, while any of its reasons stands (lineage_pending):
 * - overflow: an observation whose reference list couldn't hold every record it named, arriving without
 *   an original to recover the rest from. Only a later current observation with its own original
 *   clears it (citeFromOriginalText current); an older original, replayed or kept, never does.
 * - unread: an original that couldn't be read (sha256), cleared once that original is read.
 * - legacy: current text stored without an original before references were read after JSON escapes and
 *   from whole tool inputs (migration 71); cleared by the next complete current observation.
 * - unresolved: it names a record id that doesn't exist (sha256 holds the id); cleared once it does (citeIds).
 * Access checks read lineage_pending itself (agents.ts), so the tag is only its visible sign.
 */
export const LINEAGE_INCOMPLETE_TAG = 'lineage-incomplete';

export function markLineageIncomplete(db: DB, id: string, reason: 'overflow' | 'unread' | 'legacy' | 'unresolved' = 'overflow', sha = ''): void {
  const added = db.prepare('INSERT OR IGNORE INTO lineage_pending (record_id, reason, sha256, since) VALUES (?, ?, ?, ?)').run(id, reason, sha, nowIso()).changes > 0;
  // An editor opened before this sees the record changed (its save is refused, not applied over it).
  if (added) db.prepare('UPDATE records SET updated_at = ? WHERE id = ?').run(nowIso(), id);
  db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, 'rule', ?) ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule'").run(id, LINEAGE_INCOMPLETE_TAG, nowIso());
}

/** A complete reference set was recorded for the record's current observation: its overflow reason is answered. */
export function clearOverflow(db: DB, id: string): void {
  // Only while the record shows the source's text: text kept behind an owner edit came from an earlier, incomplete
  // version whose references this observation doesn't cover (callers also pass no held observation).
  if (db.prepare('SELECT 1 FROM records WHERE id = ? AND owner_override = 1').get(id)) return;
  const released = db.prepare("DELETE FROM lineage_pending WHERE record_id = ? AND reason = 'overflow'").run(id).changes > 0;
  // What was built on it while it was incomplete keeps a hold of its own, as for a legacy release.
  if (released) holdDescendants(db, id);
  liftLineageIfComplete(db, id);
}

/** Lifts the restriction once none of its reasons stands. */
export function liftLineageIfComplete(db: DB, id: string): boolean {
  if (db.prepare('SELECT 1 FROM lineage_pending WHERE record_id = ?').get(id)) return false;
  return db.prepare('DELETE FROM record_tags WHERE record_id = ? AND tag = ?').run(id, LINEAGE_INCOMPLETE_TAG).changes > 0;
}

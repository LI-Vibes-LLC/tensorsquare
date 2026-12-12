import type { DB } from '../db/db.js';
import { DEFAULT_HALF_LIVES, freshness, FRESHNESS_COLUMNS, halfLives, rankFactor, type DecayClass, type FreshnessInput, type HalfLives } from '../freshness.js';
import { findSecrets } from '../secrets.js';
import type { VectorHit } from '../vectors/store.js';
import { toEmbedText } from './index-text.js';
import { parseQuery, type ParsedQuery } from './query.js';

// Search over records: keyword (FTS5 BM25) and, when the vector index supplies semantic hits,
// hybrid ranking by reciprocal-rank fusion. Also filtered listing and facet counts.

export const HL_START = '\u0002';
export const HL_END = '\u0003';

/** Column weights for bm25(): title, headings, tags, body. */
const WEIGHTS = [10, 4, 6, 1] as const;
/** Reciprocal-rank fusion constant (Cormack et al.); damps the influence of top ranks. */
const RRF_K = 60;
/** How many keyword matches take part in fusion. */
const FUSION_DEPTH = 500;

/**
 * How meaning matches take part (search/eval.ts measures these against a known corpus; `tensorbank
 * search:eval` recommends values for the installed model):
 * - minSim: no meaning match below this counts at all;
 * - meaningOnlyMin: a record found by meaning alone (no keyword match) must be at least this close,
 *   so a nonsense query finds nothing rather than its nearest neighbours;
 * - relDrop: and within this much of the best meaning match;
 * - meaningWeight: meaning's share of reciprocal-rank fusion, keywords counting 1.
 */
export interface SearchTuning {
  minSim: number;
  meaningOnlyMin: number;
  relDrop: number;
  meaningWeight: number;
}

// Measured with nomic-embed-text-v1.5 (search:eval): nonsense queries' best match
// 0.43-0.52, unrelated topics 0.47-0.57, paraphrases 0.59-0.71. These found 13 of 13 paraphrases
// with no nonsense or unrelated results (the earlier 0.5 floor alone let nonsense through).
export const DEFAULT_TUNING: SearchTuning = { minSim: 0.5, meaningOnlyMin: 0.58, relDrop: 0.06, meaningWeight: 0.75 };
let tuning: SearchTuning = { ...DEFAULT_TUNING };

/** Sets the tuning used when a search doesn't pass its own (from config at startup). */
export function configureSearch(t: Partial<SearchTuning>): void {
  tuning = { ...DEFAULT_TUNING, ...Object.fromEntries(Object.entries(t).filter(([, v]) => typeof v === 'number' && Number.isFinite(v))) };
}

export function searchTuning(): SearchTuning {
  return { ...tuning };
}

export interface SearchParams {
  q?: string | undefined;
  project?: string | undefined;
  type?: string | undefined;
  source?: string | undefined;
  kind?: 'source' | 'derived' | undefined;
  /** Who wrote it: 'ai' (AI or agent), 'owner', 'source' or 'system'. */
  origin?: string | undefined;
  review?: string | undefined;
  /** Leave these review states out (e.g. ['rejected'] for what apps may read). */
  excludeReview?: string[] | undefined;
  /** Leave these sources out (the processing policy for apps). */
  excludeSources?: string[] | undefined;
  lifecycle?: string | undefined;
  tag?: string | undefined;
  stale?: boolean | undefined;
  pinned?: boolean | undefined;
  /** Only records with a source update held back by an owner edit. */
  held?: boolean | undefined;
  fixtures?: 'include' | 'exclude' | 'only' | undefined;
  sort?: 'relevance' | 'newest' | 'oldest' | 'updated' | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
  prefixLast?: boolean | undefined;
  /** Match any word instead of all words. */
  anyTerm?: boolean | undefined;
  /** Semantic neighbours of the query from the vector index, most similar first. */
  semantic?: VectorHit[] | undefined;
  /** An extra SQL condition on `r` (an agent's read policy). */
  extraWhere?: { sql: string; args: unknown[] } | undefined;
  /** Overrides of the configured tuning (the evaluation tries several). */
  tuning?: Partial<SearchTuning> | undefined;
  /**
   * As of a past date (YYYY-MM-DD or an instant): only what existed then, superseded records included (they were
   * current then), with freshness reckoned from that date.
   */
  asOf?: string | undefined;
  /** With asOf: sources whose records count only as they are now (apps' Gmail and Calendar); one changed since is left out. */
  asOfCurrentOnly?: string[] | undefined;
  /** Only records last sent by this device (devices.ts). */
  device?: string | undefined;
  /** Half-lives for freshness (freshness.ts halfLives); defaults when not given. */
  halfLives?: HalfLives | undefined;
  /** The query time (tests). */
  nowMs?: number | undefined;
}

export interface SearchHit {
  id: string;
  title: string;
  type: string;
  kind: 'source' | 'derived';
  project: string | null;
  source: string;
  origin_kind: string;
  review_state: string;
  lifecycle_state: string;
  is_fixture: 0 | 1;
  stale: 0 | 1;
  pinned: 0 | 1;
  revision_count: number;
  /** The version shown (a bulk confirmation sends it back: records.ts setReviewState). */
  current_revision_id: string | null;
  source_created_at: string | null;
  created_at: string;
  updated_at: string;
  /** Text around the match. Highlighted spans are wrapped in \u0002...\u0003; no HTML. */
  snippet: string;
  title_hl: string | null;
  matched: ('title' | 'headings' | 'tags' | 'body' | 'meaning')[];
  /** BM25 score (lower is better), when the keywords matched. */
  rank: number | null;
  /** Cosine similarity of the best passage, when the meaning matched. */
  similarity: number | null;
  /** How current the information is (0..1, freshness.ts), its decay class, and whether its time is unknown or it has expired. */
  freshness: number;
  freshness_class: DecayClass;
  freshness_uncertain: boolean;
  expired: boolean;
}

export interface Facet {
  value: string;
  count: number;
}

export interface SearchResult {
  total: number;
  items: SearchHit[];
  facets: { project: Facet[]; type: Facet[]; source: Facet[]; kind: Facet[]; review: Facet[]; tag: Facet[] };
  query: { match: string | null; terms: string[]; mode: 'keyword' | 'hybrid' | 'list' };
}

type FacetKey = 'project' | 'type' | 'source' | 'kind' | 'review' | 'tag';

const NO_PROJECT = '(none)';
const FTS_FROM = 'search_fts JOIN search_docs d ON d.doc_no = search_fts.rowid JOIN records r ON r.id = d.record_id';

function where(p: SearchParams, skip?: FacetKey): { sql: string; args: unknown[] } {
  const parts: string[] = [];
  const args: unknown[] = [];
  const eq = (key: FacetKey, col: string, v: string | undefined) => {
    if (v === undefined || v === '' || skip === key) return;
    if (key === 'project' && v === NO_PROJECT) parts.push('r.project IS NULL');
    else {
      parts.push(`${col} = ?`);
      args.push(v);
    }
  };
  eq('project', 'r.project', p.project);
  eq('type', 'r.type', p.type);
  eq('source', 'r.source', p.source);
  eq('kind', 'r.kind', p.kind);
  eq('review', 'r.review_state', p.review);
  if (p.origin === 'ai') parts.push("r.origin_kind IN ('ai', 'agent')");
  else if (p.origin) {
    parts.push('r.origin_kind = ?');
    args.push(p.origin);
  }
  const notIn = (col: string, values: string[] | undefined) => {
    if (!values?.length) return;
    parts.push(`${col} NOT IN (${values.map(() => '?').join(', ')})`);
    args.push(...values);
  };
  notIn('r.review_state', p.excludeReview);
  notIn('r.source', p.excludeSources);
  if (p.tag && skip !== 'tag') {
    parts.push('EXISTS (SELECT 1 FROM record_tags t WHERE t.record_id = r.id AND t.tag = ?)');
    args.push(p.tag);
  }
  const lifecycle = p.lifecycle ?? (p.asOf ? 'as-of' : 'active');
  if (lifecycle === 'all') parts.push("r.lifecycle_state NOT IN ('deleted', 'deletion_pending')");
  else if (lifecycle === 'as-of') parts.push("r.lifecycle_state IN ('active', 'superseded')");
  else {
    // A named state, never one being deleted or deleted (they leave every reader at the request).
    parts.push("r.lifecycle_state = ? AND r.lifecycle_state NOT IN ('deleted', 'deletion_pending')");
    args.push(lifecycle);
  }
  if (p.held) parts.push('EXISTS (SELECT 1 FROM revisions v WHERE v.record_id = r.id AND v.applied = 0)');
  if (p.stale !== undefined) parts.push(`r.stale = ${p.stale ? 1 : 0}`);
  if (p.pinned !== undefined) parts.push(`r.pinned = ${p.pinned ? 1 : 0}`);
  if (p.asOf) {
    // What existed then: made (at the source, else here) by the end of that day.
    const cut = asOfInstant(p.asOf);
    parts.push(`(${MADE_AT}) <= ?`);
    args.push(cut);
    // Whose text then the bank knows: a version from by then (one first collected later, known changed at its source
    // after that date, has no text of that date here and is left out).
    parts.push(`EXISTS (SELECT 1 FROM revisions v WHERE v.record_id = r.id AND v.applied = 1 AND ${VERSION_AT} <= ?)`);
    args.push(cut);
    // For apps and bots, a record whose version of that date is unverified text (unverifiedVersion: from before a
    // lineage release, changed since) is out here, before it is matched, counted, faceted, ranked or paged: its words
    // never move a count or take a candidate's place (QC417-2).
    if (p.extraWhere) {
      parts.push(`NOT EXISTS (SELECT 1 FROM revisions u WHERE u.id = (${VERSION_THEN_ID_SQL}) AND u.id IS NOT r.current_revision_id
        AND EXISTS (SELECT 1 FROM revisions v WHERE v.record_id = r.id AND v.applied = 1 AND ${VERSION_AT} > ?)
        AND EXISTS (SELECT 1 FROM lineage_releases l WHERE l.record_id = r.id AND l.released_at > u.created_at))`);
      args.push(cut, cut);
    }
    // And matching as it read then: a record changed since must match in its text of that date (the index holds
    // today's), by the index's own rules (textmatch.ts), so a word added later doesn't find it and one excluded does
    // leave it out.
    const parsed = p.q ? parseQuery(p.q, { prefixLast: p.prefixLast ?? false, anyTerm: p.anyTerm ?? false }) : null;
    // The index is asked for the positive words only (searchInSnapshot): exclusions are judged on the text of that
    // date, for every record (today's text may have gained an excluded word since). Without exclusions, a record
    // unchanged since is matched by the index already.
    if (parsed?.terms.length) {
      const then = `tb_textmatch((${REVISION_THEN_SQL}), COALESCE((SELECT group_concat(t.tag, ' ') FROM record_tags t WHERE t.record_id = r.id), ''), ?)`;
      if (parsed.spec.negative.length) {
        parts.push(then);
        args.push(cut, JSON.stringify(parsed.spec));
      } else {
        parts.push(`(NOT EXISTS (SELECT 1 FROM revisions v WHERE v.record_id = r.id AND v.applied = 1 AND ${VERSION_AT} > ?) OR ${then})`);
        args.push(cut, cut, JSON.stringify(parsed.spec));
      }
    }
    // Sources apps may read only as they are now (Gmail, Calendar): one changed since has no as-of version for them,
    // so it is out before anything is matched, counted or ranked.
    if (p.asOfCurrentOnly?.length) {
      parts.push(`NOT (r.source IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM revisions v WHERE v.record_id = r.id AND v.applied = 1 AND ${VERSION_AT} > ?))`);
      args.push(JSON.stringify(p.asOfCurrentOnly), cut);
    }
  }
  if (p.device) {
    parts.push('r.device_id = ?');
    args.push(p.device);
  }
  if (p.fixtures === 'exclude') parts.push('r.is_fixture = 0');
  if (p.fixtures === 'only') parts.push('r.is_fixture = 1');
  if (p.extraWhere) {
    parts.push(`(${p.extraWhere.sql})`);
    args.push(...p.extraWhere.args);
  }
  return { sql: parts.length ? parts.join(' AND ') : '1', args };
}

const HIT_COLUMNS = `r.id, r.title, r.type, r.kind, r.project, r.source, r.origin_kind, r.review_state, r.lifecycle_state, r.is_fixture,
  r.stale, r.pinned, r.revision_count, r.current_revision_id, r.source_created_at, r.created_at, r.updated_at,
  r.decay_class, (SELECT sr.decay_class FROM source_rules sr WHERE sr.source = r.source) AS rule_class, r.source_modified_at, r.verified_at, r.valid_until`;

/** The end of an as-of day (a bare date means through that day), as stored instants compare. */
export function asOfInstant(s: string): string {
  const t = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T23:59:59.999Z`) : Date.parse(s);
  if (!Number.isFinite(t)) throw new RangeError('as_of is not a date.');
  return new Date(t).toISOString();
}

/**
 * When a record was made at its source, for as-of questions (on r). A calendar event's source_created_at is when it
 * takes place (calendar.ts: Today and retention go by it), not when it was made: for those, unknown here.
 */
const SOURCE_MADE = "(CASE WHEN r.source = 'gcal' THEN NULL ELSE r.source_created_at END)";
/**
 * The same for existence and versions: a derived record (a digest, a summary) carries its input's date as its
 * information date (freshness), but exists only from when it was written here, and its versions from when stored.
 */
const SOURCE_MADE_EXISTS = "(CASE WHEN r.source = 'gcal' OR r.kind = 'derived' THEN NULL ELSE r.source_created_at END)";
/**
 * When a record existed by (on r): made at its source, else (a calendar event) its first version's modification time
 * there, else when it arrived here.
 */
const MADE_AT = `COALESCE(${SOURCE_MADE_EXISTS}, CASE WHEN r.source = 'gcal' THEN (SELECT v1.source_modified_at FROM revisions v1 WHERE v1.record_id = r.id AND v1.seq = 1) END, r.created_at)`;

/**
 * When a revision's text was the record's at its source (v: the revision, r: its record): the source's own
 * modification time when it sent one, else, for the first version, when the record was made at its source, else
 * when the revision was stored here.
 */
const VERSION_AT = `(CASE WHEN r.kind = 'derived' THEN v.created_at ELSE COALESCE(v.source_modified_at, CASE WHEN v.seq = 1 THEN ${SOURCE_MADE_EXISTS} END, v.created_at) END)`;

/** A record's title and text as of an instant (one `?`), as a JSON pair: its newest applied version from by then. */
const REVISION_THEN_SQL = `SELECT json_array(v.title, v.body_md) FROM revisions v WHERE v.record_id = r.id AND v.applied = 1 AND ${VERSION_AT} <= ?
  ORDER BY v.seq DESC LIMIT 1`;

/** The id of that version (one `?`). */
const VERSION_THEN_ID_SQL = `SELECT v.id FROM revisions v WHERE v.record_id = r.id AND v.applied = 1 AND ${VERSION_AT} <= ? ORDER BY v.seq DESC LIMIT 1`;

/**
 * A record's title and text as of a date: null when today's text is that text (nothing changed since); `unknown` when
 * the bank has no version from by then (as-of searches leave such records out).
 */
export function textAsOf(db: DB, id: string, asOf: string, opts: { verifiedOnly?: boolean } = {}): { id: string; title: string; body_md: string } | null | 'unknown' {
  const cut = asOfInstant(asOf);
  const versions = `FROM revisions v JOIN records r ON r.id = v.record_id WHERE v.record_id = ? AND v.applied = 1`;
  if (!db.prepare(`SELECT 1 ${versions} AND ${VERSION_AT} > ?`).get(id, cut)) return null;
  const v = db.prepare(`SELECT v.id, v.title, v.body_md ${versions} AND ${VERSION_AT} <= ? ORDER BY v.seq DESC LIMIT 1`).get(id, cut) as { id: string; title: string; body_md: string } | undefined;
  if (!v) return 'unknown';
  // For apps and bots: a version from before the record was released from a hold (lineage_releases) is unverified text,
  // never given (records.ts holds what was built on such versions too: QC416-4). Unknown, as a version that wasn't there.
  if (opts.verifiedOnly && unverifiedVersion(db, id, v.id)) return 'unknown';
  return v;
}

/**
 * Whether a version of a record is from before it was released from a lineage hold (its unverified text then became
 * readable as the current version only): not its current version, and older than a release.
 */
export function unverifiedVersion(db: DB, recordId: string, revisionId: string): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM revisions v JOIN records r ON r.id = v.record_id
        WHERE v.id = ? AND v.record_id = ? AND r.current_revision_id IS NOT v.id
          AND EXISTS (SELECT 1 FROM lineage_releases l WHERE l.record_id = v.record_id AND l.released_at > v.created_at)`,
    )
    .get(revisionId, recordId);
}

/** As-of results show the text of that date: the title and a passage around the first word found, not today's. */
function asOfText(db: DB, items: SearchHit[], p: SearchParams, terms: string[]): SearchHit[] {
  if (!p.asOf) return items;
  // For apps and bots, a record whose version of that date is unverified text was left out by where() (QC416-4, QC417-2).
  return items.map((h) => {
    const then = textAsOf(db, h.id, p.asOf!);
    if (!then || then === 'unknown') return h; // unknown: left out by where() already
    const body = then.body_md.replace(/\s+/g, ' ');
    const low = body.toLowerCase();
    const at = terms.map((t) => low.indexOf(t.toLowerCase())).filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? 0;
    const start = Math.max(0, at - 80);
    const snippet = `${start > 0 ? '…' : ''}${body.slice(start, start + 240)}${start + 240 < body.length ? '…' : ''}`;
    // The version shown is that one: a review sent with it is refused (records.ts setReviewState), never confirming today's.
    return { ...h, title: then.title, title_hl: null, snippet, current_revision_id: then.id };
  });
}

/** The moment freshness is reckoned from: as-of, else now. */
function queryTime(p: SearchParams): number {
  return p.asOf ? Date.parse(asOfInstant(p.asOf)) : (p.nowMs ?? Date.now());
}

/** Adds freshness to a hit row (whose freshness columns came with HIT_COLUMNS). */
function withFreshness<T extends object>(row: T, p: SearchParams): T & Pick<SearchHit, 'freshness' | 'freshness_class' | 'freshness_uncertain' | 'expired'> {
  // As of a date, the review state freshness counts is the one of that date (freshness_review, hitColumns); the hit
  // still shows, and access still goes by, today's.
  // Likewise its creation time (freshness_created: a calendar event's start isn't one; the hit still shows it).
  const { freshness_review, freshness_created, ...rest } = row as T & { freshness_review?: string; freshness_created?: string | null };
  const input = (freshness_review !== undefined ? { ...rest, review_state: freshness_review, source_created_at: freshness_created ?? null } : rest) as unknown as FreshnessInput;
  const f = freshness(input, queryTime(p), p.halfLives ?? DEFAULT_HALF_LIVES);
  return { ...(rest as T), freshness: Math.round(f.value * 1000) / 1000, freshness_class: f.class, freshness_uncertain: f.uncertain, expired: f.expired };
}

/** The SQL rank factor for freshness (tb_rankfactor, registered in db.ts), with its arguments. */
function rankFactorSql(p: SearchParams): { sql: string; args: unknown[] } {
  const hl = p.halfLives ?? DEFAULT_HALF_LIVES;
  const t = timeColumns(p);
  return {
    sql: `tb_rankfactor(r.decay_class, (SELECT sr.decay_class FROM source_rules sr WHERE sr.source = r.source), r.source, ${t.review}, r.origin_kind, r.type,
      ${t.created}, ${t.modified}, ${t.verified}, r.valid_until, ?, ?, ?)`,
    args: [queryTime(p), hl.transient, hl.ordinary],
  };
}

/**
 * The times freshness is reckoned from. As of a date: the version shown (its time, VERSION_AT) and a verification
 * only if it came by then, never a later change or check (the instant is inlined: asOfInstant made it, an ISO time).
 */
function timeColumns(p: SearchParams): { created: string; modified: string; verified: string; review: string } {
  if (!p.asOf) return { created: 'r.source_created_at', modified: 'r.source_modified_at', verified: 'r.verified_at', review: 'r.review_state' };
  const cut = `'${asOfInstant(p.asOf)}'`;
  return {
    // When it was made at its source, as freshness falls back to it (a calendar event's start isn't: SOURCE_MADE).
    created: SOURCE_MADE,
    // The shown version's own source time (its modification, else, for the first, the record's creation at its source);
    // never when it was stored here: importing doesn't make information younger, and an undated one stays undated.
    modified: `(SELECT COALESCE(v.source_modified_at, CASE WHEN v.seq = 1 THEN ${SOURCE_MADE} END) FROM revisions v WHERE v.record_id = r.id AND v.applied = 1 AND ${VERSION_AT} <= ${cut} ORDER BY v.seq DESC LIMIT 1)`,
    // The confirmation in force then: the latest review decision by then, if a confirmation, gives its time (a later
    // re-confirmation doesn't erase it, a change since doesn't count); with no decision recorded by then, as now if by then.
    verified: `(SELECT CASE WHEN e.state = 'confirmed' THEN e.at END FROM (SELECT state, at FROM review_events WHERE record_id = r.id AND at <= ${cut} ORDER BY at DESC, id DESC LIMIT 1) e
      UNION ALL SELECT CASE WHEN r.verified_at <= ${cut} THEN r.verified_at END LIMIT 1)`,
    // Confirmed by then (its confirmation time, else, made confirmed, when it was made); a later confirmation doesn't
    // make it durable in the past.
    // The latest review decision by then (review_events), else as it is now unless confirmed only since.
    review: `COALESCE((SELECT e.state FROM review_events e WHERE e.record_id = r.id AND e.at <= ${cut} ORDER BY e.at DESC, e.id DESC LIMIT 1),
      (CASE WHEN r.review_state = 'confirmed' AND COALESCE(r.verified_at, r.created_at) > ${cut} THEN 'unreviewed' ELSE r.review_state END))`,
  };
}

/** HIT_COLUMNS with the freshness times of the search's moment (timeColumns). */
function hitColumns(p: SearchParams): string {
  if (!p.asOf) return HIT_COLUMNS;
  const t = timeColumns(p);
  return `${HIT_COLUMNS.replace('r.source_modified_at, r.verified_at', `${t.modified} AS source_modified_at, ${t.verified} AS verified_at`)}, ${t.review} AS freshness_review, ${t.created} AS freshness_created`;
}

const ORDER: Record<string, string> = {
  newest: 'COALESCE(r.source_created_at, r.created_at) DESC, r.id DESC',
  oldest: 'COALESCE(r.source_created_at, r.created_at) ASC, r.id ASC',
  updated: 'r.updated_at DESC, r.id DESC',
};

type HitRow = Omit<SearchHit, 'snippet' | 'title_hl' | 'matched' | 'rank' | 'similarity' | 'freshness' | 'freshness_class' | 'freshness_uncertain' | 'expired'>;
interface Highlights {
  title_hl: string;
  headings_hl: string;
  tags_hl: string;
  body_hl: string;
  rank_score: number;
}

const HIGHLIGHT_COLUMNS = `bm25(search_fts, ${WEIGHTS.join(', ')}) AS rank_score,
  highlight(search_fts, 0, '${HL_START}', '${HL_END}') AS title_hl,
  snippet(search_fts, 1, '${HL_START}', '${HL_END}', '…', 10) AS headings_hl,
  snippet(search_fts, 2, '${HL_START}', '${HL_END}', '…', 10) AS tags_hl,
  snippet(search_fts, 3, '${HL_START}', '${HL_END}', '…', 24) AS body_hl`;

function keywordHit(r: HitRow, h: Highlights, similarity: number | null): SearchHit {
  const has = (s: string | null) => !!s && s.includes(HL_START);
  const matched: SearchHit['matched'] = [];
  if (has(h.title_hl)) matched.push('title');
  if (has(h.headings_hl)) matched.push('headings');
  if (has(h.tags_hl)) matched.push('tags');
  if (has(h.body_hl)) matched.push('body');
  if (similarity !== null) matched.push('meaning');
  const snippet = has(h.body_hl) ? h.body_hl : has(h.headings_hl) ? h.headings_hl : h.body_hl;
  return { ...(r as SearchHit), snippet, title_hl: h.title_hl, matched, rank: h.rank_score, similarity };
}

/** The passage that matched by meaning, trimmed for display. */
function passage(title: string, bodyMd: string, hit: VectorHit): string {
  const embed = toEmbedText(title, bodyMd);
  // The embedding text has markup stripped, which can join a credential the record splits: the passage
  // (and a margin either side, for a token cut at its edge) is checked, and withheld if it holds one.
  if (findSecrets(embed.slice(Math.max(0, hit.start - 200), hit.end + 200)).length) return '[passage withheld: it may contain a credential]';
  const text = embed.slice(hit.start, hit.end).replace(/\s+/g, ' ').trim();
  return text.length > 240 ? `${text.slice(0, 240).trimEnd()}…` : text;
}

const jsonIds = (ids: string[]) => JSON.stringify(ids);

function excludedIds(db: DB, exclude: string): Set<string> {
  return new Set(
    (db.prepare('SELECT d.record_id FROM search_fts JOIN search_docs d ON d.doc_no = search_fts.rowid WHERE search_fts MATCH ?').all(exclude) as { record_id: string }[]).map(
      (r) => r.record_id,
    ),
  );
}

export type AppMatch = 'all' | 'any' | 'meaning' | 'none';

/**
 * How apps search (memory.ts appSearch, and the search evaluation): every word, with meaning;
 * when nothing matched a query of several words, any of its (uncommon) words, without meaning.
 * Call inside the caller's read transaction.
 */
export function searchLikeApps(db: DB, params: Omit<SearchParams, 'extraWhere'>, readable: { sql: string; args: unknown[] } | 'unrestricted'): { out: SearchResult; matched: AppMatch } {
  // What the reader may read: required, so a caller can't search as the owner by leaving it out ('unrestricted' only for
  // the owner's own search evaluation).
  const base: SearchParams = readable === 'unrestricted' ? params : { ...params, extraWhere: readable };
  let out = searchRecords(db, base);
  let matched: AppMatch = out.total > 0 ? (out.items.every((i) => i.matched.length === 1 && i.matched[0] === 'meaning') ? 'meaning' : 'all') : 'none';
  if (out.total === 0 && base.q && out.query.terms.length > 1) {
    out = searchRecords(db, { ...base, semantic: undefined, anyTerm: true });
    if (out.total > 0) matched = 'any';
  }
  return { out, matched };
}

/** Selection, counts, facets and hydration all read one database snapshot. */
export function searchRecords(db: DB, p: SearchParams): SearchResult {
  return db.transaction(() => searchInSnapshot(db, p))();
}

function searchInSnapshot(db: DB, given: SearchParams): SearchResult {
  // The owner's half-lives (Settings), read once per search.
  const p: SearchParams = { ...given, halfLives: given.halfLives ?? halfLives(db) };
  const limit = Math.max(1, Math.min(p.limit ?? 50, 200));
  // The library pages through every record, so the offset must reach the end of a large bank.
  const offset = Math.max(0, Math.min(p.offset ?? 0, 10_000_000));
  const parsedQ = p.q ? parseQuery(p.q, { prefixLast: p.prefixLast ?? false, anyTerm: p.anyTerm ?? false }) : null;
  // As of a date, the index (today's text) finds candidates by the positive words; where() applies the whole search,
  // exclusions included, to the text of that date.
  const parsed = parsedQ && p.asOf ? { ...parsedQ, match: parsedQ.positiveMatch } : parsedQ;
  // An any-word search whose words are all common ones ("how to be a") matches nothing, not
  // everything (a missing query lists every record).
  if (p.anyTerm && p.q && !parsed && parseQuery(p.q)) {
    return { total: 0, items: [], facets: { project: [], type: [], source: [], kind: [], review: [], tag: [] }, query: { match: null, terms: [], mode: 'keyword' } };
  }
  const w = where(p);
  const sort = p.sort ?? (parsed ? 'relevance' : 'newest');
  // Meaning matches compare today's text: not for an as-of search.
  const semantic = parsed && sort === 'relevance' && p.semantic?.length && !p.asOf ? p.semantic : null;

  if (semantic) return hybrid(db, p, parsed!, semantic, w, limit, offset);

  let items: SearchHit[];
  let total: number;
  if (parsed) {
    const cond = `search_fts MATCH ? AND ${w.sql}`;
    total = (db.prepare(`SELECT COUNT(*) AS n FROM ${FTS_FROM} WHERE ${cond}`).get(parsed.match, ...w.args) as { n: number }).n;
    // Relevance: BM25 (lower is better) kept in part by freshness (a factor 0.7..1 makes a stale match's score less good).
    const rf = rankFactorSql(p);
    const order = sort === 'relevance' ? `(rank_score * ${rf.sql}) ASC, r.id DESC` : ORDER[sort]!;
    const rows = db
      .prepare(`SELECT ${hitColumns(p)}, ${HIGHLIGHT_COLUMNS} FROM ${FTS_FROM} WHERE ${cond} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .all(parsed.match, ...w.args, ...(sort === 'relevance' ? rf.args : []), limit, offset) as (HitRow & Highlights)[];
    items = rows.map(({ rank_score, title_hl, headings_hl, tags_hl, body_hl, ...r }) => withFreshness(keywordHit(r, { rank_score, title_hl, headings_hl, tags_hl, body_hl }, null), p));
  } else {
    const from = 'records r LEFT JOIN search_docs d ON d.record_id = r.id LEFT JOIN search_fts f ON f.rowid = d.doc_no';
    total = (db.prepare(`SELECT COUNT(*) AS n FROM records r WHERE ${w.sql}`).get(...w.args) as { n: number }).n;
    const rows = db
      .prepare(`SELECT ${hitColumns(p)}, substr(COALESCE(f.body, ''), 1, 240) AS snippet FROM ${from} WHERE ${w.sql} ORDER BY ${ORDER[sort === 'relevance' ? 'newest' : sort]!} LIMIT ? OFFSET ?`)
      .all(...w.args, limit, offset) as (HitRow & { snippet: string })[];
    items = rows.map((r) => withFreshness({ ...r, snippet: r.snippet.length >= 240 ? `${r.snippet.trimEnd()}…` : r.snippet, title_hl: null, matched: [], rank: null, similarity: null }, p) as SearchHit);
  }

  return {
    total,
    items: asOfText(db, items, p, parsed?.terms ?? []),
    facets: facets(db, p, parsed?.match ?? null, null),
    query: { match: parsed?.match ?? null, terms: parsed?.terms ?? [], mode: parsed ? 'keyword' : 'list' },
  };
}

/** Keyword and semantic rankings fused by reciprocal rank; either kind of match qualifies a record. */
function hybrid(
  db: DB,
  p: SearchParams,
  parsed: ParsedQuery,
  semanticIn: VectorHit[],
  w: { sql: string; args: unknown[] },
  limit: number,
  offset: number,
): SearchResult {
  const t: SearchTuning = { ...tuning, ...(p.tuning ?? {}) };
  // "-word" excludes records containing that word, however they matched.
  const excluded = parsed.exclude ? excludedIds(db, parsed.exclude) : null;
  const keyword = (
    db
      .prepare(`SELECT r.id, bm25(search_fts, ${WEIGHTS.join(', ')}) AS s FROM ${FTS_FROM} WHERE search_fts MATCH ? AND ${w.sql} ORDER BY s, r.id DESC LIMIT ?`)
      .all(parsed.match, ...w.args, FUSION_DEPTH) as { id: string }[]
  ).map((r) => r.id);
  // Meaning matches: above the floor, and, for a record no keyword matched, clearly close (absolute
  // and relative to the best): the nearest neighbours of a nonsense query are not results.
  const keywordSet = new Set(keyword);
  const floorAll = semanticIn.filter((h) => h.sim >= t.minSim && !excluded?.has(h.record_id));
  // The best match is the best this search may show (its access, lifecycle and filters applied
  // first): a hidden or filtered-out record must not raise the bar for the rest.
  const allowed = new Set(
    (db.prepare(`SELECT r.id FROM records r WHERE r.id IN (SELECT value FROM json_each(?)) AND ${w.sql}`).all(jsonIds(floorAll.map((h) => h.record_id)), ...w.args) as {
      id: string;
    }[]).map((r) => r.id),
  );
  const floor = floorAll.filter((h) => allowed.has(h.record_id));
  const best = floor.reduce((m, h) => Math.max(m, h.sim), 0);
  const qualifies = (h: VectorHit) => keywordSet.has(h.record_id) || (h.sim >= t.meaningOnlyMin && h.sim >= best - t.relDrop);
  const sem = floor.filter(qualifies);
  const semById = new Map(sem.map((h) => [h.record_id, h]));

  const score = new Map<string, number>();
  keyword.forEach((id, i) => score.set(id, (score.get(id) ?? 0) + 1 / (RRF_K + i + 1)));
  sem.forEach((h, i) => score.set(h.record_id, (score.get(h.record_id) ?? 0) + t.meaningWeight / (RRF_K + i + 1)));
  // Freshness within the relevant results (bounded: rankFactor keeps 0.7..1 of a score).
  const hl = p.halfLives ?? DEFAULT_HALF_LIVES;
  const at = queryTime(p);
  for (const r of db.prepare(`SELECT r.id, ${FRESHNESS_COLUMNS} FROM records r WHERE r.id IN (SELECT value FROM json_each(?))`).all(jsonIds([...score.keys()])) as (FreshnessInput & { id: string })[]) {
    score.set(r.id, score.get(r.id)! * rankFactor(freshness(r, at, hl).value));
  }
  const fusedAll = [...score.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1)).map(([id]) => id);
  // The same text saved twice (an app and a bot saving one note) shows once, at its better rank:
  // removed from the ranked list before paging, so counts and offsets agree with what is shown.
  const textOf = new Map(
    (db.prepare('SELECT id, title, body_sha256 FROM records WHERE id IN (SELECT value FROM json_each(?))').all(jsonIds(fusedAll)) as { id: string; title: string; body_sha256: string }[]).map(
      (r) => [r.id, `${r.title}\n${r.body_sha256}`],
    ),
  );
  const seenText = new Set<string>();
  const ordered = fusedAll.filter((id) => {
    const key = textOf.get(id);
    if (key === undefined) return false;
    if (seenText.has(key)) return false;
    seenText.add(key);
    return true;
  });
  const pageIds = ordered.slice(offset, offset + limit);

  // Keyword matches beyond the fusion window follow the fused list in BM25 order, so every match
  // stays reachable and counted (less any repeating the text of one already in the fused list).
  let tailTotal = 0;
  if (keyword.length === FUSION_DEPTH) {
    const fused = jsonIds(fusedAll);
    const tailCond = `search_fts MATCH ? AND ${w.sql} AND r.id NOT IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM records x WHERE x.id IN (SELECT value FROM json_each(?)) AND x.title = r.title AND x.body_sha256 = r.body_sha256)`;
    tailTotal = (db.prepare(`SELECT COUNT(*) AS n FROM ${FTS_FROM} WHERE ${tailCond}`).get(parsed.match, ...w.args, fused, fused) as { n: number }).n;
    const want = offset + limit - Math.max(offset, ordered.length);
    if (want > 0 && tailTotal > 0) {
      const tail = db
        .prepare(`SELECT r.id, bm25(search_fts, ${WEIGHTS.join(', ')}) AS s FROM ${FTS_FROM} WHERE ${tailCond} ORDER BY s, r.id DESC LIMIT ? OFFSET ?`)
        .all(parsed.match, ...w.args, fused, fused, want, Math.max(0, offset - ordered.length)) as { id: string }[];
      pageIds.push(...tail.map((t) => t.id));
    }
  }

  const rows = new Map(
    (
      db.prepare(`SELECT ${hitColumns(p)}, r.body_md FROM records r WHERE r.id IN (SELECT value FROM json_each(?))`).all(jsonIds(pageIds)) as (HitRow & {
        body_md: string;
      })[]
    ).map((r) => [
      r.id,
      r,
    ]),
  );
  const highlights = new Map(
    (
      db
        .prepare(`SELECT d.record_id, ${HIGHLIGHT_COLUMNS} FROM ${FTS_FROM} WHERE search_fts MATCH ? AND d.record_id IN (SELECT value FROM json_each(?))`)
        .all(parsed.match, jsonIds(pageIds)) as (Highlights & { record_id: string })[]
    ).map((h) => [h.record_id, h]),
  );
  const items: SearchHit[] = [];
  for (const id of pageIds) {
    const row = rows.get(id);
    if (!row) continue;
    const { body_md, ...r } = row;
    const h = highlights.get(id);
    const s = semById.get(id) ?? null;
    if (h) items.push(withFreshness(keywordHit(r, h, s?.sim ?? null), p));
    else items.push(withFreshness({ ...r, snippet: s ? passage(r.title, body_md, s) : '', title_hl: null, matched: ['meaning'], rank: null, similarity: s?.sim ?? null }, p) as SearchHit);
  }

  return {
    total: ordered.length + tailTotal,
    items,
    // Facets count matches outside the current filters too (to offer them): meaning matches that
    // qualify by the same bar, whatever their facet value.
    facets: facets(db, p, parsed.match, jsonIds(floorAll.filter(qualifies).map((h) => h.record_id))),
    query: { match: parsed.match, terms: parsed.terms, mode: 'hybrid' },
  };
}

function facets(db: DB, p: SearchParams, match: string | null, semanticIds: string | null): SearchResult['facets'] {
  const count = (key: FacetKey, expr: string, joinTags = false): Facet[] => {
    const w = where(p, key);
    let base: string;
    let cond: string;
    let args: unknown[];
    if (match && semanticIds) {
      base = 'records r';
      cond = `(r.id IN (SELECT d.record_id FROM search_fts JOIN search_docs d ON d.doc_no = search_fts.rowid WHERE search_fts MATCH ?) OR r.id IN (SELECT value FROM json_each(?))) AND ${w.sql}`;
      args = [match, semanticIds, ...w.args];
    } else if (match) {
      base = FTS_FROM;
      cond = `search_fts MATCH ? AND ${w.sql}`;
      args = [match, ...w.args];
    } else {
      base = 'records r';
      cond = w.sql;
      args = w.args;
    }
    const from = joinTags ? `${base} JOIN record_tags t ON t.record_id = r.id` : base;
    return (
      db.prepare(`SELECT ${expr} AS value, COUNT(*) AS count FROM ${from} WHERE ${cond} GROUP BY 1 ORDER BY count DESC, value LIMIT 50`).all(...args) as Facet[]
    ).map((f) => ({ value: String(f.value), count: f.count }));
  };
  return {
    project: count('project', `COALESCE(r.project, '${NO_PROJECT}')`),
    type: count('type', 'r.type'),
    source: count('source', 'r.source'),
    kind: count('kind', 'r.kind'),
    review: count('review', 'r.review_state'),
    tag: count('tag', 't.tag', true),
  };
}

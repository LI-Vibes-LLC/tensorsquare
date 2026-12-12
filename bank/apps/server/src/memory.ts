import { agentPolicy, APP_EXCLUDED_SOURCES, readFilter, saveProject, type AgentPolicy } from './agents.js';
import { digestOf } from './digests.js';
import { audit } from './audit.js';
import type { DB } from './db/db.js';
import { currentPrincipal, getPrincipal, sourceLabel, type Principal } from './principals.js';
import { addEdge, appReviseRecord, getRecord, getTags, insertRecord, normalizeTags, RecordError, recordIdsIn, type RecordRow, withoutNul } from './records.js';
import { basisOf, RELATIONS, isRelation, type EdgeBy } from './relations.js';
import { sourceRule } from './sources.js';
import { HL_END, HL_START, searchLikeApps, type SearchParams } from './search/search.js';
import { findSecrets, redactSecrets } from './secrets.js';
import { ID_PATTERN, sha256hex } from './util.js';
import { noteProvided } from './provided.js';
import type { VectorIndex } from './vectors/index.js';
import { splitFilters } from './search/filters.js';

// What connected apps (ChatGPT, Codex, bots) can do with the owner's records: search, read and
// save memories. Everything an app saves is unreviewed until the owner confirms it. Bots are
// further limited by their policy (agents.ts).

/** An inline citation of a record, as answers and memories write them. */
export const MEMORY_CITATION_RE = new RegExp(`\\[(rec_${ID_PATTERN})\\]`, 'g');

export const MEMORY_LIMITS = {
  titleMax: 200,
  contentMax: 50_000,
  /** Saves per connection per rolling hour. */
  perHour: 120,
  relatedMax: 20,
  /** Records cited inline ([rec_…]) in one memory. */
  citationsMax: 100,
  modelMax: 100,
  conversationMax: 200,
  searchResults: 10,
  /** Pages an app may ask for (search's page argument): the first 100 results. */
  searchPages: 10,
  fetchMaxChars: 100_000,
};

/** Sources apps may not read (DEC-10: Gmail is opted in per label, which no build has yet). Defined in agents.ts. */
export { APP_EXCLUDED_SOURCES };

const RECORD_ID_RE = new RegExp(`^rec_${ID_PATTERN}$`);

// A credential in anything an app saves refuses the save; the value is never echoed back.
export { findSecrets };

function normalizeType(t: string | undefined): string {
  const v = (t ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  // Checked as stored: the rewrite (ghp\_… to ghp-…) can make a credential.
  return v && !findSecrets(v).length ? v : 'note';
}

export interface MemoryInput {
  title: string;
  content_md: string;
  project?: string | null | undefined;
  type?: string | undefined;
  tags?: string[] | undefined;
  related_record_ids?: string[] | undefined;
  model?: string | undefined;
  conversation?: string | undefined;
}

export type SaveOutcome =
  | { status: 'saved'; record_id: string }
  | { status: 'duplicate'; record_id: string }
  | { status: 'rejected'; errors: string[] };

/**
 * The records a memory cites inline ([rec_…]): what it is built on. Stored as cites edges, they make
 * it readable only where each of them is (agents.ts withLineage) and block it when one is deleted.
 * A connection can cite only what it can read; problems go to errors by position, never echoing an
 * id. Used by saves and imports alike.
 */
export function citedRecords(db: DB, principal: Principal, title: string, content: string, errors: string[]): string[] {
  const bracketed = [...new Set([...`${title}\n${content}`.matchAll(MEMORY_CITATION_RE)].map((m) => m[1]!))];
  // A record named by its bare id (a fetch result pasted in: "id": "rec_…") is cited too: the saved text may
  // be that record's, so it may be saved only by one that can read it, and depends on it. Every id counts, whether
  // or not such a record exists, so the answer never tells a connection that one it can't read exists.
  const bare = recordIdsIn(`${title}\n${content}`).filter((id) => !bracketed.includes(id));
  const cited = [...bracketed, ...bare];
  if (cited.length > MEMORY_LIMITS.citationsMax) {
    errors.push(`At most ${MEMORY_LIMITS.citationsMax} cited records.`);
    return [];
  }
  cited.forEach((id, i) => {
    if (!readable(db, principal, id)) errors.push(`Citation ${i + 1} is not a TensorBank record you can read.`);
  });
  return cited;
}

/**
 * Saves a memory as an unreviewed record attributed to the connection. Identical saves return the
 * existing record. Everything (who may read what, the inbox, the rate limit, duplicates, the insert) uses
 * the connection as it is now, re-read inside one immediate transaction: one disabled, removed or limited
 * since its request was authenticated is held to that.
 */
export function saveMemory(db: DB, principal: Principal, input: MemoryInput, nowMs = Date.now(), via?: string): SaveOutcome {
  return db
    .transaction((): SaveOutcome => {
      const fresh = currentPrincipal(db, principal);
      const inactive = (p: Principal): boolean => p.status !== 'active' || !!p.removed_at || (!!p.ceiling && inactive(p.ceiling));
      if (inactive(fresh)) {
        audit(db, { actor: principal.id, action: 'memory.save', outcome: 'rejected', detail: { errors: ['connection disabled'], ...(via ? { via } : {}) } });
        return { status: 'rejected', errors: ['This connection is disabled.'] };
      }
      return saveMemoryLocked(db, fresh, input, nowMs, via);
    })
    .immediate();
}

function saveMemoryLocked(db: DB, principal: Principal, input: MemoryInput, nowMs: number, via?: string): SaveOutcome {
  const reject = (errors: string[]): SaveOutcome => {
    audit(db, { actor: principal.id, action: 'memory.save', outcome: 'rejected', detail: { errors, ...(via ? { via } : {}) } });
    return { status: 'rejected', errors };
  };
  // Saves are a source too (named after the connection): paused or off in Sources, nothing is saved.
  const rule = sourceRule(db, sourceLabel(principal));
  if (rule.mode !== 'collect') return reject([`Saving from ${principal.name} is ${rule.mode === 'paused' ? 'paused' : 'turned off'} in TensorBank's Sources.`]);
  // Checked as stored: without NUL characters (records.ts withoutNul), which could otherwise join what the checks missed.
  const title = withoutNul(input.title).trim();
  const content = withoutNul(input.content_md).trim();
  const errors: string[] = [];
  if (!title || title.length > MEMORY_LIMITS.titleMax) errors.push(`title must be 1-${MEMORY_LIMITS.titleMax} characters.`);
  if (!content || content.length > MEMORY_LIMITS.contentMax) errors.push(`content_md must be 1-${MEMORY_LIMITS.contentMax} characters.`);
  // Every field that gets stored (record, tags, revision note, audit) is checked, not just the text.
  const secrets = findSecrets([title, content, input.model ?? '', input.conversation ?? '', input.project ?? '', input.type ?? '', ...(input.tags ?? [])].join('\n'));
  if (secrets.length) {
    errors.push(`The memory appears to contain ${secrets.join(' and ')}. TensorBank does not store credentials; remove it and save again.`);
  }
  let tags: string[] = [];
  try {
    tags = normalizeTags(input.tags ?? []);
  } catch (err) {
    errors.push(err instanceof RecordError ? err.message : String(err));
  }
  const related = [...new Set(input.related_record_ids ?? [])];
  if (related.length > MEMORY_LIMITS.relatedMax) errors.push(`At most ${MEMORY_LIMITS.relatedMax} related_record_ids.`);
  related.slice(0, MEMORY_LIMITS.relatedMax).forEach((id, i) => {
    // A bot may only link to records it can read, so a link can't reveal that a record exists.
    // Reported by position: the value itself is never echoed into errors or the audit log.
    if (!readable(db, principal, id)) errors.push(`related_record_ids[${i}] is not a TensorBank record you can read.`);
  });
  const cited = citedRecords(db, principal, title, content, errors);
  if (errors.length) return reject(errors);

  // Bots write to their inbox project (or one their policy allows), tagged with their team, under their own rate limit.
  const policy = principal.kind === 'agent' ? agentPolicy(principal) : null;
  const perHour = policy ? policy.write.perHour : MEMORY_LIMITS.perHour;
  if (perHour === 0) return reject(['This bot can read TensorBank but not save to it.']);
  const since = new Date(nowMs - 3600_000).toISOString();
  const recent = recentWrites(db, principal.id, since);
  if (recent >= perHour) return reject([`This connection saved ${recent} times in the last hour; the limit is ${perHour}. Try again later.`]);
  const team = teamWriteRefusal(db, principal, since);
  if (team) return reject([team]);
  if (policy && principal.team) tags = [...new Set([...tags, `team/${principal.team.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`])];

  // A duplicate the connection can no longer read (e.g. moved into a denied project) is not
  // reported, so the duplicate check can't be used to probe hidden records. Every candidate is
  // checked: a hidden copy must not mask a readable one.
  const candidates = db
    .prepare("SELECT id FROM records WHERE origin_principal_id = ? AND body_sha256 = ? AND title = ? AND lifecycle_state <> 'deleted' ORDER BY created_at")
    .all(principal.id, sha256hex(content), title) as { id: string }[];
  const existing = candidates.find((c) => readable(db, principal, c.id));
  if (existing) {
    audit(db, { actor: principal.id, action: 'memory.save', target: existing.id, outcome: 'ok', detail: { duplicate: true, ...(via ? { via } : {}) } });
    return { status: 'duplicate', record_id: existing.id };
  }

  const model = input.model?.trim().slice(0, MEMORY_LIMITS.modelMax) || null;
  const conversation = input.conversation?.trim().slice(0, MEMORY_LIMITS.conversationMax) || null;
  const note = `Saved by ${principal.name}${via ? throughText(principal) : ''}${model ? ` (${model})` : ''}${conversation ? ` from "${conversation}"` : ''}`;
  let recordId: string;
  // The links it gives are its own inference, not the owner's.
  const saver: EdgeBy = { origin: principal.kind === 'agent' ? 'agent' : 'ai', principalId: principal.id };
  try {
    recordId = db.transaction(() => {
      const id = insertRecord(db, {
        kind: 'source',
        type: normalizeType(input.type),
        title,
        // A bot's save goes to its inbox, or to another project its policy lets it name (saveProject).
        project: policy ? botSaveProject(principal, policy, input.project) : (input.project ?? null),
        source: sourceLabel(principal),
        bodyMd: content,
        originKind: principal.kind === 'agent' ? 'agent' : 'ai',
        originPrincipalId: principal.id,
        actor: principal.id,
        // Unreviewed unless the source's rule (Sources) says this app's saves arrive confirmed.
        tags,
        tagOrigin: 'ai',
        note,
      });
      for (const r of related) addEdge(db, id, r, 'relates_to', saver);
      for (const r of cited) addEdge(db, id, r, 'cites', saver);
      return id;
    })();
  } catch (err) {
    if (err instanceof RecordError) return reject([err.message]);
    throw err;
  }
  audit(db, { actor: principal.id, action: 'memory.save', target: recordId, outcome: 'ok', detail: { model, related: related.length, ...(via ? { via } : {}) } });
  return { status: 'saved', record_id: recordId };
}

/** How a call made through another connection is described: a dot through the owner's app, a sub-bot through its primary. */
function throughText(p: Principal): string {
  return p.ceiling ? ` through ${p.ceiling.name}` : ' through the ChatGPT connection';
}

/**
 * The bot whose limits a write counts against with it: a sub-bot's primary, or a primary bot that has sub-bots (null
 * otherwise). A primary and its sub-bots share the primary's limits.
 */
function primaryOf(db: DB, p: Principal): Principal | null {
  if (p.parent_id && p.ceiling?.kind === 'agent') return p.ceiling;
  if (p.kind === 'agent' && !p.parent_id && db.prepare('SELECT 1 FROM principals WHERE parent_id = ? LIMIT 1').get(p.id)) return p;
  return null;
}

/**
 * Why a write is refused on its team's account (null if it isn't): a sub-bot saves as itself, but never more than its
 * primary bot may: the primary's Sources rule applies, the primary must be allowed to save, and the primary's hourly
 * allowance covers the primary and all its sub-bots together (no new sub-bot adds room).
 */
export function teamWriteRefusal(db: DB, p: Principal, since: string): string | null {
  const primary = primaryOf(db, p);
  if (!primary) return null;
  // Whoever of the team writes (the primary itself too: a proposal checks no other rule).
  const rule = sourceRule(db, sourceLabel(primary));
  if (rule.mode !== 'collect') return `Saving from ${primary.name} (and its sub-bots) is ${rule.mode === 'paused' ? 'paused' : 'turned off'} in TensorBank's Sources.`;
  const limit = agentPolicy(primary).write.perHour;
  if (limit === 0) return `${primary.name} can read TensorBank but not save to it, so neither can its sub-bots.`;
  const ids = [primary.id, ...(db.prepare('SELECT id FROM principals WHERE parent_id = ?').all(primary.id) as { id: string }[]).map((r) => r.id)];
  // Saves, new versions and metadata proposals: everything the team writes for the owner to look at.
  const proposals = db.prepare('SELECT COUNT(*) AS n FROM metadata_proposals WHERE principal_id = ? AND created_at >= ?');
  const n = ids.reduce((sum, id) => sum + recentWrites(db, id, since) + (proposals.get(id, since) as { n: number }).n, 0);
  return n >= limit ? `${primary.name} and its sub-bots saved ${n} times in the last hour; the limit is ${limit}. Try again later.` : null;
}

/** The project a bot's save goes to (agents.ts saveProject); a sub-bot's, only one its primary may save to as well. */
function botSaveProject(p: Principal, policy: AgentPolicy, requested: string | undefined | null): string {
  const target = saveProject(policy, requested);
  if (!(p.parent_id && p.ceiling?.kind === 'agent')) return target;
  const primary = agentPolicy(p.ceiling);
  const allowed = [primary.write.project, ...(primary.write.projects ?? [])].some((x) => x.toLowerCase() === target.toLowerCase());
  return allowed ? target : saveProject(primary, requested);
}

/** What a connection wrote in the last hour: memories saved plus new versions of them (one rate limit for both). */
function recentWrites(db: DB, principalId: string, since: string): number {
  const saved = (db.prepare('SELECT COUNT(*) AS n FROM records WHERE origin_principal_id = ? AND created_at >= ?').get(principalId, since) as { n: number }).n;
  const revised = (db.prepare("SELECT COUNT(*) AS n FROM revisions WHERE actor = ? AND seq > 1 AND origin_kind IN ('agent', 'ai') AND created_at >= ?").get(principalId, since) as { n: number }).n;
  return saved + revised;
}

export interface MemoryUpdate {
  record_id: string;
  title?: string | undefined;
  /** The whole new text, or */
  content_md?: string | undefined;
  /** text added to the end of the current one. */
  append_md?: string | undefined;
  note?: string | undefined;
}

export type UpdateOutcome = { status: 'updated'; record_id: string; revision: number } | { status: 'unchanged'; record_id: string } | { status: 'rejected'; errors: string[] };

/**
 * A new version of a memory this connection saved (G2: a guide or running log keeps one id, with its history in the
 * record's revisions). Only its own saves (not imports, not anything else), while it can still read them, the owner
 * hasn't edited or rejected them, and under the same checks and rate limit as a save. A confirmed memory goes back to
 * review; whatever was built on it goes stale.
 */
export function updateMemory(db: DB, principal: Principal, input: MemoryUpdate, nowMs = Date.now(), via?: string): UpdateOutcome {
  return db
    .transaction((): UpdateOutcome => {
      const fresh = currentPrincipal(db, principal);
      const reject = (errors: string[]): UpdateOutcome => {
        audit(db, { actor: principal.id, action: 'memory.update', outcome: 'rejected', detail: { errors, ...(via ? { via } : {}) } });
        return { status: 'rejected', errors };
      };
      const inactive = (p: Principal): boolean => p.status !== 'active' || !!p.removed_at || (!!p.ceiling && inactive(p.ceiling));
      if (inactive(fresh)) return reject(['This connection is disabled.']);
      const policy = fresh.kind === 'agent' ? agentPolicy(fresh) : null;
      const perHour = policy ? policy.write.perHour : MEMORY_LIMITS.perHour;
      if (perHour === 0) return reject(['This bot can read TensorBank but not save to it.']);
      const rule = sourceRule(db, sourceLabel(fresh));
      if (rule.mode !== 'collect') return reject([`Saving from ${fresh.name} is ${rule.mode === 'paused' ? 'paused' : 'turned off'} in TensorBank's Sources.`]);
      const id = input.record_id.trim();
      // The same answer for a record that is missing, hidden, someone else's or not a saved memory (never says which). A save
      // has no source reference; an import (whatever its connection is called) has one.
      const r = RECORD_ID_RE.test(id) ? getRecord(db, id) : undefined;
      const mine =
        !!r && r.origin_principal_id === fresh.id && r.source === sourceLabel(fresh) && r.source_ref === null && r.kind === 'source' && r.review_state !== 'rejected' && r.lifecycle_state === 'active' && readable(db, fresh, id);
      if (!r || !mine) return reject(['That is not a memory this connection saved and can still read.']);
      // A bot may change only what is in a project it may save to now (its inbox, or one its policy lists).
      if (policy && (!r.project || botSaveProject(fresh, policy, r.project).toLowerCase() !== r.project.toLowerCase())) return reject(['That memory is in a project this bot may no longer save to.']);
      if ((input.content_md === undefined) === (input.append_md === undefined)) return reject(['Give content_md (the whole new text) or append_md (text to add), not both.']);
      // Checked as stored: without NUL characters (records.ts withoutNul).
      const title = withoutNul(input.title ?? r.title).trim();
      const content = withoutNul(input.content_md !== undefined ? input.content_md : `${r.body_md.trimEnd()}\n\n${input.append_md ?? ''}`).trim();
      const note = input.note?.trim().slice(0, 300) || null;
      const errors: string[] = [];
      if (!title || title.length > MEMORY_LIMITS.titleMax) errors.push(`title must be 1-${MEMORY_LIMITS.titleMax} characters.`);
      if (!content || content.length > MEMORY_LIMITS.contentMax) errors.push(`The new text must be 1-${MEMORY_LIMITS.contentMax} characters.`);
      const secrets = findSecrets([title, content, note ?? ''].join('\n'));
      if (secrets.length) errors.push(`The new version appears to contain ${secrets.join(' and ')}. TensorBank does not store credentials; remove it and try again.`);
      citedRecords(db, fresh, title, content, errors);
      if (errors.length) return reject(errors);
      if (title === r.title && sha256hex(content) === r.body_sha256) return { status: 'unchanged', record_id: id };
      const recent = recentWrites(db, fresh.id, new Date(nowMs - 3600_000).toISOString());
      if (recent >= perHour) return reject([`This connection saved ${recent} times in the last hour; the limit is ${perHour}. Try again later.`]);
      const team = teamWriteRefusal(db, fresh, new Date(nowMs - 3600_000).toISOString());
      if (team) return reject([team]);
      try {
        appReviseRecord(db, id, {
          title,
          bodyMd: content,
          originKind: fresh.kind === 'agent' ? 'agent' : 'ai',
          actor: fresh.id,
          note: `Updated by ${fresh.name}${via ? throughText(fresh) : ''}${note ? `: ${note}` : ''}`,
        });
      } catch (err) {
        if (err instanceof RecordError) return reject([err.message]);
        throw err;
      }
      const revision = getRecord(db, id)!.revision_count;
      audit(db, { actor: principal.id, action: 'memory.update', target: id, outcome: 'ok', detail: { revision, mode: input.content_md !== undefined ? 'replace' : 'append', ...(via ? { via } : {}) } });
      return { status: 'updated', record_id: id, revision };
    })
    .immediate();
}

// ------------------------------------------------------------------ search and fetch

export interface AppSearchResult {
  id: string;
  title: string;
  url: string;
  snippet: string;
  type: string;
  kind: 'source' | 'derived';
  project: string | null;
  source: string;
  date: string;
  review_state: string;
  fixture: boolean;
  stale: boolean;
  /** Which parts matched: title, headings, tags, body (keywords) and/or meaning (vectors). */
  matched_by: string[];
}

/**
 * Splits `project:"Lantern" banner type:summary` into free text and filters, as the Library's search box does
 * (search/filters.ts: a filter inside a "quoted phrase" is part of the phrase, QC407-4).
 */
export function parseAppQuery(query: string): { text: string; filters: Pick<SearchParams, 'project' | 'type' | 'tag' | 'source' | 'kind'> } {
  const { rest, found } = splitFilters(query.slice(0, 500), true);
  const f = found ?? {};
  return {
    text: rest.replace(/\s+/g, ' ').trim(),
    filters: { project: f.project, type: f.type, tag: f.tag, source: f.source, kind: f.kind === 'source' || f.kind === 'derived' ? f.kind : undefined },
  };
}

export function recordUrl(adminOrigin: string, id: string): string {
  return `${adminOrigin}/library?r=${id}`;
}

/**
 * Whether this connection may read the record: it exists and isn't deleted, apps may read its source,
 * and, for a bot, its policy allows it and the owner hasn't rejected it.
 */
export function readable(db: DB, principal: Principal, id: string): boolean {
  if (!RECORD_ID_RE.test(id)) return false;
  const cond = readableSql(principal);
  return !!db.prepare(`SELECT 1 FROM records r WHERE r.id = ? AND ${cond.sql}`).get(id, ...cond.args);
}

/**
 * The condition on `r` behind readable(): also applied to search, links (so a link never reveals
 * more) and bot indexes. Includes lineage: a summary or answer is readable only if everything it
 * was built from is (agents.ts readFilter).
 */
export function readableSql(principal: Principal): { sql: string; args: unknown[] } {
  return readFilter(principal);
}

/** Any of the owner's apps (ChatGPT, Codex): who AI work and Ask evidence are for. */
export const OWNER_APP: Principal = { id: 'owner-app', kind: 'chatgpt', name: 'owner app', team: null, status: 'active', created_at: '' };

/**
 * What the owner's apps may read, as a condition on `r`: for choosing records that will be sent to
 * ChatGPT (work inputs, Ask evidence, topic syntheses), so nothing is chosen that delivery refuses.
 */
export function ownerAppReadSql(): { sql: string; args: unknown[] } {
  return readFilter(OWNER_APP);
}

/**
 * Search for apps: keywords and meaning (when the vector index is ready), falling back to any
 * keyword if nothing matches. Rejected records and excluded sources are left out; bots see only
 * what their policy allows.
 */
export async function appSearch(
  db: DB,
  principal: Principal,
  query: string,
  adminOrigin: string,
  vectors?: VectorIndex,
  /** The connection a ChatGPT dot used to search as this bot (recorded in the audit entry). */
  via?: string,
  /** Which page of results (1 is the first), MEMORY_LIMITS.searchResults to a page. */
  page = 1,
): Promise<{ results: AppSearchResult[]; total: number; matched: 'all' | 'any' | 'meaning' | 'none'; next_page: number | null }> {
  const pageNo = Math.max(1, Math.min(Math.trunc(page) || 1, MEMORY_LIMITS.searchPages));
  const { text, filters } = parseAppQuery(query);
  const semantic = text && vectors ? await vectors.nearest(text) : undefined; // the only async step
  // Policy, selection and the returned rows come from one read snapshot.
  const { out, matched } = db.transaction(() => {
    const base: Omit<SearchParams, 'extraWhere'> = {
      ...filters,
      q: text || undefined,
      lifecycle: 'active',
      excludeReview: ['rejected'],
      // Sources apps may not read (Gmail outside shared labels) are left out by the read rule.
      limit: MEMORY_LIMITS.searchResults,
      offset: (pageNo - 1) * MEMORY_LIMITS.searchResults,
      semantic,
    };
    return searchLikeApps(db, base, readableSql(currentPrincipal(db, principal)));
  })();
  const clean = (s: string) => s.replaceAll(HL_START, '').replaceAll(HL_END, '').replace(/\s+/g, ' ').trim();
  const results = out.items.map((h) => ({
    id: h.id,
    title: h.title,
    url: recordUrl(adminOrigin, h.id),
    snippet: clean(h.snippet),
    type: h.type,
    kind: h.kind,
    project: h.project,
    source: h.source,
    date: h.source_created_at ?? h.created_at,
    review_state: h.review_state,
    fixture: h.is_fixture === 1,
    stale: h.stale === 1,
    matched_by: h.matched,
  }));
  // The whole query is redacted, then shortened: people sometimes paste a key into a search, and
  // cutting first could leave a key too short to recognise.
  audit(db, { actor: principal.id, action: 'memory.search', outcome: 'ok', detail: { query: redactSecrets(query).text.slice(0, 200), results: out.total, matched, ...(pageNo > 1 ? { page: pageNo } : {}), ...(via ? { via } : {}) } });
  // Which records it was given, in order (Access → What was provided).
  noteProvided(db, { principal, via, tool: 'search', ask: query, ids: results.map((r) => r.id) });
  const more = (pageNo - 1) * MEMORY_LIMITS.searchResults + out.items.length < out.total && pageNo < MEMORY_LIMITS.searchPages;
  return { results, total: out.total, matched, next_page: more ? pageNo + 1 : null };
}

export interface AppDocument {
  id: string;
  title: string;
  text: string;
  url: string;
  metadata: Record<string, unknown>;
}

/**
 * A long record read in parts: rec_…#p2 is its second part. Parts end at a line break where one is near the size, so
 * the same text is always split the same way; each part says which comes next.
 */
const PART_ID = new RegExp(`^(rec_${ID_PATTERN})(?:#p([1-9][0-9]{0,4})(?:\\.([0-9a-z]{8}))?)?$`);

/** Which version of a record a part belongs to: a continuation is read only from the version its first part was. */
const versionTag = (r: Pick<RecordRow, 'current_revision_id' | 'body_sha256'>) => sha256hex(`${r.current_revision_id ?? ''}\n${r.body_sha256}`).slice(0, 8);

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;

/** Where a long text's parts start and end (fetchMaxChars each, cut at the last line break in its final fifth). */
export function fetchParts(text: string, size = MEMORY_LIMITS.fetchMaxChars): { start: number; end: number }[] {
  const parts: { start: number; end: number }[] = [];
  for (let start = 0; start < text.length || parts.length === 0; ) {
    let end = Math.min(start + size, text.length);
    if (end < text.length) {
      const cut = text.lastIndexOf('\n', end);
      if (cut > start + size * 0.8) end = cut + 1;
      // Never between the two halves of a character outside the Basic Multilingual Plane (an emoji).
      else if (isHighSurrogate(text.charCodeAt(end - 1))) end--;
    }
    parts.push({ start, end });
    start = end;
  }
  return parts;
}

/** The full record for an app, with provenance and links. Undefined if it doesn't exist or apps may not read it. */
export function appFetch(db: DB, principal: Principal, id: string, adminOrigin: string, via?: string): AppDocument | undefined {
  // One read snapshot: the permission check (with the connection's current policy), the record,
  // its tags and its links all see the same state, so a concurrent change can't slip between the
  // check and the read. The audit entry is written afterwards.
  const m = PART_ID.exec(id);
  const doc = m ? db.transaction(() => fetchInSnapshot(db, currentPrincipal(db, principal), m[1]!, adminOrigin, m[2] ? Number(m[2]) : 1, m[3] ?? null))() : undefined;
  audit(db, { actor: principal.id, action: 'memory.fetch', target: m ? m[1]! : '(not a record id)', outcome: doc ? 'ok' : 'denied', ...(via || (m && m[2]) ? { detail: { ...(via ? { via } : {}), ...(m?.[2] ? { part: Number(m[2]) } : {}) } } : {}) });
  if (doc && m) noteProvided(db, { principal, via, tool: 'fetch', ids: [m[1]!] });
  return doc;
}

function fetchInSnapshot(db: DB, principal: Principal, id: string, adminOrigin: string, part = 1, version: string | null = null): AppDocument | undefined {
  const r: RecordRow | undefined = readable(db, principal, id) ? getRecord(db, id) : undefined;
  if (!r) return undefined;

  // Links to records this connection can't read are left out (exactly the readable() rule).
  const { sql: linkCond, args: linkArgs } = readableSql(principal);
  // The author's name only, and only when a connection wrote it (not every connection's, on every fetch: CQ349-3).
  const authorName = r.origin_kind !== 'owner' && r.origin_principal_id ? (db.prepare('SELECT name FROM principals WHERE id = ?').get(r.origin_principal_id) as { name: string } | undefined)?.name : undefined;
  // Each with who asserted it and whether that makes it confirmed (the owner's or TensorBank's own), stated (the record's
  // text) or inferred (AI or a bot), and how sure they said they were. Never why: that is in the asserter's words, which
  // may draw on what this connection can't read.
  type LinkRow = { rel: string; id: string; title: string; origin: string; confidence: number | null };
  const asLink = (l: LinkRow, rel: string) => ({ rel, id: l.id, title: l.title, asserted_by: l.origin, basis: basisOf(l.origin), ...(l.confidence !== null ? { confidence: l.confidence } : {}) });
  const links = [
    ...(db
      .prepare(`SELECT e.rel, r.id, r.title, e.origin, e.confidence FROM edges e JOIN records r ON r.id = e.dst_id WHERE e.src_id = ? AND ${linkCond} ORDER BY e.rel, r.title LIMIT 50`)
      .all(r.id, ...linkArgs) as LinkRow[]).map((l) => asLink(l, l.rel)),
    ...(
      db
        .prepare(`SELECT e.rel, r.id, r.title, e.origin, e.confidence FROM edges e JOIN records r ON r.id = e.src_id WHERE e.dst_id = ? AND ${linkCond} ORDER BY e.rel, r.title LIMIT 50`)
        .all(r.id, ...linkArgs) as LinkRow[]
    ).map((l) => asLink(l, isRelation(l.rel) ? RELATIONS[l.rel].inverseKey : `${l.rel} (incoming)`)),
  ];
  // A long record in parts (fetchParts): the one asked for, and where the next is. One past the last is not there. A
  // later part names the version its first part was read from: if the record has changed since, none of it is given
  // (its parts would no longer follow on), and the reader starts again from the first.
  const tag = versionTag(r);
  if (part > 1 && version !== tag) {
    return {
      id: r.id,
      title: r.title,
      text: `[This record has changed since its earlier parts were read. Fetch ${r.id} again to read it from the start.]`,
      url: recordUrl(adminOrigin, r.id),
      metadata: { changed: true, restart_id: r.id },
    };
  }
  const parts = fetchParts(r.body_md);
  const p = parts[part - 1];
  if (!p) return undefined;
  const truncated = parts.length > 1;
  const next = part < parts.length ? `${r.id}#p${part + 1}.${tag}` : null;
  // A long record's digest (digests.ts), if this connection may read it: the place to start.
  const digestId = digestOf(db, r.id);
  const digest = digestId && readable(db, principal, digestId) ? digestId : null;
  const lead = digest && part === 1 ? `> A digest of this ${r.type === 'conversation' ? 'conversation' : 'record'} (its outcome, decisions and open items): [${digest}]. Read that first.\n\n` : '';
  const where = truncated ? `${part > 1 ? `[Part ${part} of ${parts.length}.]\n\n` : ''}` : '';
  const tail = next ? `\n\n[... part ${part} of ${parts.length}; ${r.body_md.length - p.end} more characters: fetch ${next} for the next part]` : '';
  return {
    id: r.id,
    title: r.title,
    text: `${lead}${where}${r.body_md.slice(p.start, p.end)}${tail}`,
    url: recordUrl(adminOrigin, r.id),
    metadata: {
      kind: r.kind,
      type: r.type,
      project: r.project,
      source: r.source,
      written_by: r.origin_kind === 'owner' ? 'owner' : r.origin_principal_id ? (authorName ?? r.origin_kind) : r.origin_kind,
      review_state: r.review_state,
      lifecycle_state: r.lifecycle_state,
      stale: r.stale === 1,
      fixture: r.is_fixture === 1,
      pinned: r.pinned === 1,
      edited_by_owner: r.owner_override === 1,
      tags: getTags(db, r.id).map((t) => t.tag),
      original_date: r.source_created_at,
      saved_at: r.created_at,
      updated_at: r.updated_at,
      revisions: r.revision_count,
      truncated,
      ...(truncated ? { part, parts: parts.length, next_part_id: next } : {}),
      digest_record_id: digest,
      links,
    },
  };
}

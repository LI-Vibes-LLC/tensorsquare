import { readFilter, readsPrivateContext } from './agents.js';
import { callsUncitedTool } from './textrefs.js';
import type { DB } from './db/db.js';
import { readerPrincipal, type Principal, type Reader } from './principals.js';
import { citationsOutside, RecordError, recordIdsIn, type RecordRow } from './records.js';
import { nameKey, spelledIn } from './names.js';
import { findSecrets, findSecretsAcross, findSecretsBetween, TooManyToCheck } from './secrets.js';
import { newId, normalizeQuote, nowIso } from './util.js';

// People and organizations: who appears in the owner's records. The same reading pass that finds
// commitments (commitments.ts, task "commitments") names the people and organizations a record
// mentions, each with a quote TensorBank checks. Names are matched to one entity by a loose key
// (case, accents and punctuation ignored) and by aliases; the owner renames, adds aliases, notes and
// merges duplicates. A mention is readable where its record and the result it was read in are, so
// an entity shows to an app or bot only through records it may read.

export const PEOPLE_LIMITS = { itemsMax: 40, nameMax: 120, roleMax: 200, noteMax: 8000 };

export class MergeError extends Error {}

export type EntityKind = 'person' | 'organization';

export interface PersonInput {
  name: string;
  kind: EntityKind;
  role?: string | null | undefined;
  organization?: string | null | undefined;
  quote: string;
}

export interface EntityRow {
  id: string;
  kind: EntityKind;
  name: string;
  note: string | null;
  /** Records the owner's note cites (JSON list). */
  note_cites?: string;
  /** Names the note may refer to the entity by (JSON list, add-only; keepNoteNames). */
  note_names?: string;
  /** 1 once the note held what an uncited TensorBank tool returned (add-only): for the owner's unlimited apps only. */
  note_private?: number;
  /** 1 once a record the note cites was released from a lineage hold (records.ts holdDescendants): owner's only. */
  note_held?: number;
  owner_set: 0 | 1;
  created_at: string;
  updated_at: string;
}

const norm = (s: string) => normalizeQuote(s);

export { nameKey } from './names.js';

export function validatePeople(people: unknown, records: Map<string, RecordRow>): { errors: string[]; people: PersonInput[] } {
  // Required (an empty list when the record names no one): accepted without it, a reading would drop the record's
  // people (afterPeople replaces them) though the worker never looked.
  if (people === undefined) {
    return {
      errors: [
        'people is required for this task: a list (empty if the record names no one). If your tensorbank_submit_result tool shows no people field, your copy of the TensorBank tool list is out of date: tell the owner to refresh the TensorBank connector (or reconnect it), then submit again.',
      ],
      people: [],
    };
  }
  if (!Array.isArray(people)) return { errors: ['people must be a list.'], people: [] };
  const errors: string[] = [];
  if (people.length > PEOPLE_LIMITS.itemsMax) errors.push(`At most ${PEOPLE_LIMITS.itemsMax} people and organizations.`);
  const bodies = [...records.values()].map((r) => norm(r.body_md));
  const out: PersonInput[] = [];
  people.slice(0, PEOPLE_LIMITS.itemsMax).forEach((raw, i) => {
    const p = (raw ?? {}) as Partial<Record<keyof PersonInput, unknown>>;
    const name = typeof p.name === 'string' ? norm(p.name) : '';
    const quote = typeof p.quote === 'string' ? norm(p.quote) : '';
    const role = typeof p.role === 'string' && p.role.trim() ? norm(p.role) : null;
    const organization = typeof p.organization === 'string' && p.organization.trim() ? norm(p.organization) : null;
    if (p.kind !== 'person' && p.kind !== 'organization') errors.push(`people[${i}].kind must be "person" or "organization".`);
    if (name.length < 2 || name.length > PEOPLE_LIMITS.nameMax || !nameKey(name)) errors.push(`people[${i}].name must be 2-${PEOPLE_LIMITS.nameMax} characters.`);
    if (role && role.length > PEOPLE_LIMITS.roleMax) errors.push(`people[${i}].role must be at most ${PEOPLE_LIMITS.roleMax} characters.`);
    if (organization && organization.length > PEOPLE_LIMITS.nameMax) errors.push(`people[${i}].organization must be at most ${PEOPLE_LIMITS.nameMax} characters.`);
    if (quote.length < 3 || quote.length > 500) errors.push(`people[${i}].quote must be 3-500 characters copied from the record.`);
    else if (!bodies.some((b) => b.includes(quote))) errors.push(`people[${i}].quote does not appear verbatim in the record.`);
    for (const id of citationsOutside([name, role ?? '', organization ?? '', quote].join('\n'), records)) errors.push(`people[${i}] cites [${id}], which is not one of this work item's records.`);
    out.push({ name, kind: p.kind === 'organization' ? 'organization' : 'person', role, organization, quote });
  });
  // All of them together, and each person's fields with each other (QC336-2: shown as one entry, in more than one order).
  const secrets = [
    ...new Set([
      ...findSecrets(out.flatMap((x) => [x.name, x.role ?? '', x.organization ?? '', x.quote]).join('\n')),
      ...out.flatMap((x) => findSecretsAcross([x.name, x.role, x.organization, x.quote])),
    ]),
  ];
  if (secrets.length) errors.push(`The people list contains ${secrets.join(' and ')}. Leave credentials out.`);
  return { errors, people: out };
}

/**
 * The credentials a reading's people would store once resolved (QC337-2): entries naming one entity (the same name key,
 * or an alias of one already there) become one mention for the record, their roles and organizations combined, so each
 * such group's fields are read together, each with each other. Before anything is written (afterPeople replaces the
 * record's mentions, so nothing stored joins them).
 */
export function peopleCredential(db: DB, people: PersonInput[], sourceId: string | null = null): string[] {
  const groups = new Map<string, (string | null | undefined)[]>();
  const alias = db.prepare('SELECT entity_id FROM entity_aliases WHERE kind = ? AND alias_key = ?');
  for (const p of people) {
    const key = nameKey(p.name);
    const target = (alias.get(p.kind, key) as { entity_id: string } | undefined)?.entity_id ?? `new:${p.kind}:${key}`;
    const g = groups.get(target) ?? [];
    g.push(p.name, p.role, p.organization, p.quote);
    groups.set(target, g);
  }
  const found = new Set<string>();
  for (const [target, g] of groups) {
    for (const s of findSecretsAcross(g)) found.add(s);
    // An entry already there: the new mention is shown with its name, note and aliases (QC338-1) and with the mentions
    // other records keep (QC339-1; this record's own are replaced). What was stored before was checked as it arrived.
    if (!target.startsWith('new:')) {
      const stored = [...entityFields(db, target), ...mentionStrings(db, target, sourceId)];
      try {
        for (const s of across2(stored, g.filter((x): x is string => !!x))) found.add(s);
      } catch (err) {
        // Not checked is never passed: the reading is refused (and can be submitted again once the history is smaller).
        if (err instanceof TooManyToCheck) found.add('a check too large to finish (an entry with a very long history)');
        else throw err;
      }
    }
  }
  return [...found];
}

/**
 * Stored mentions of an entity, for the records given (those a merge combined), each read across its fields: name,
 * role, organization, quote, and the names and quotes the record used.
 */
function mentionCredential(db: DB, entityId: string, records: string[]): string[] {
  if (!records.length) return [];
  const mentions = db
    .prepare('SELECT record_id, name, role, organization, quote FROM entity_mentions WHERE entity_id = ? AND record_id IN (SELECT value FROM json_each(?))')
    .all(entityId, JSON.stringify(records)) as { record_id: string; name: string | null; role: string | null; organization: string | null; quote: string }[];
  const names = db.prepare('SELECT name, quote FROM entity_mention_names WHERE entity_id = ? AND record_id = ?');
  const found = new Set<string>();
  for (const m of mentions) {
    const used = (names.all(entityId, m.record_id) as { name: string; quote: string }[]).flatMap((n) => [n.name, n.quote]);
    for (const s of findSecretsAcross([m.name, m.role, m.organization, m.quote, ...used])) found.add(s);
  }
  return [...found];
}

/** The entity a name refers to (by its key or an alias), created if new. */
function resolve(db: DB, kind: EntityKind, name: string, now: string): string {
  const key = nameKey(name);
  const hit = db.prepare('SELECT entity_id FROM entity_aliases WHERE kind = ? AND alias_key = ?').get(kind, key) as { entity_id: string } | undefined;
  if (hit) return hit.entity_id;
  // Random, never derived from the name: an id a reader is shown must not let them test guesses at a name they may not see.
  const id = newId('ent');
  db.prepare('INSERT INTO entities (id, kind, name, note, owner_set, created_at, updated_at) VALUES (?, ?, ?, NULL, 0, ?, ?)').run(id, kind, name, now, now);
  db.prepare('INSERT INTO entity_aliases (kind, alias_key, alias, entity_id) VALUES (?, ?, ?, ?)').run(kind, key, name, id);
  return id;
}

/**
 * After a reading of a record is stored (inside submitResult's transaction): its mentions are
 * replaced by the new ones. Entities no record mentions any more go, unless the owner edited them.
 */
export function afterPeople(db: DB, sourceId: string, resultId: string, people: PersonInput[]): void {
  const now = nowIso();
  db.prepare('DELETE FROM entity_mentions WHERE record_id = ?').run(sourceId);
  db.prepare('DELETE FROM entity_mention_names WHERE record_id = ?').run(sourceId);
  const named = db.prepare('INSERT OR IGNORE INTO entity_mention_names (entity_id, record_id, name, quote) VALUES (?, ?, ?, ?)');
  const add = db.prepare(
    `INSERT INTO entity_mentions (entity_id, record_id, result_record_id, role, organization, quote, created_at, name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (entity_id, record_id) DO UPDATE SET role = COALESCE(excluded.role, entity_mentions.role), organization = COALESCE(excluded.organization, entity_mentions.organization)`,
  );
  // Each mention keeps the name it used: apps and bots see only names from mentions they may read.
  // Every name a record uses for an entity is kept with its quote (one mention per record and entity,
  // any number of names: entity_mention_names).
  for (const p of people) {
    const id = resolve(db, p.kind, p.name, now);
    add.run(id, sourceId, resultId, p.role ?? null, p.organization ?? null, p.quote, now, p.name);
    named.run(id, sourceId, p.name, p.quote);
  }
  pruneEntities(db);
}

function pruneEntities(db: DB): void {
  db.prepare('DELETE FROM entities WHERE owner_set = 0 AND NOT EXISTS (SELECT 1 FROM entity_mentions m WHERE m.entity_id = entities.id)').run();
}

/**
 * A deleted record's part in People (deletion.ts purge): its mentions and the names and quotes it used go (as source,
 * or as the reading that found them); entities nothing mentions any more go; an entity still mentioned elsewhere
 * keeps only the names other records use (unless the owner edited it). Inside the caller's transaction.
 */
export function forgetRecordMentions(db: DB, recordId: string): void {
  const affected = (
    db
      .prepare('SELECT entity_id FROM entity_mentions WHERE record_id = ? OR result_record_id = ? UNION SELECT entity_id FROM entity_mention_names WHERE record_id = ?')
      .all(recordId, recordId, recordId) as { entity_id: string }[]
  ).map((r) => r.entity_id);
  db.prepare('DELETE FROM entity_mention_names WHERE record_id = ? OR (entity_id, record_id) IN (SELECT entity_id, record_id FROM entity_mentions WHERE result_record_id = ?)').run(recordId, recordId);
  db.prepare('DELETE FROM entity_mentions WHERE record_id = ? OR result_record_id = ?').run(recordId, recordId);
  pruneEntities(db);
  for (const id of affected) {
    const e = db.prepare('SELECT name, note_names, owner_set FROM entities WHERE id = ?').get(id) as { name: string; note_names: string | null; owner_set: number } | undefined;
    if (!e || e.owner_set) continue;
    const used = (
      db.prepare('SELECT name FROM entity_mention_names WHERE entity_id = ? UNION SELECT name FROM entity_mentions WHERE entity_id = ? AND name IS NOT NULL').all(id, id) as { name: string }[]
    ).map((r) => r.name);
    // Mentions from before names were kept (name NULL) use each alias their quote spells, as their quote spells it (as
    // visibleNames reads them).
    const aliasKeys = (db.prepare('SELECT alias_key FROM entity_aliases WHERE entity_id = ?').all(id) as { alias_key: string }[]).map((a) => a.alias_key);
    for (const m of db.prepare('SELECT quote FROM entity_mentions WHERE entity_id = ? AND name IS NULL').all(id) as { quote: string }[]) {
      for (const k of aliasKeys) {
        const s = spelledIn(m.quote, k);
        if (s && !used.includes(s)) used.push(s);
      }
    }
    const keys = new Set(used.map(nameKey));
    if (!keys.size) {
      // No remaining record names it (an older mention's quote spells none of its names, "Ana called."): its name and
      // aliases came only from what was deleted, so the entry goes, with what is left of it (a reading again finds it).
      for (const sql of ['DELETE FROM entity_mention_names WHERE entity_id = ?', 'DELETE FROM entity_mentions WHERE entity_id = ?', 'DELETE FROM entity_aliases WHERE entity_id = ?', 'DELETE FROM entities WHERE id = ? AND owner_set = 0'])
        db.prepare(sql).run(id);
      continue;
    }
    // A spelling only the deleted record used goes too, though its key stays ("Mrs. Ana Ruiz" where the others say "Ana
    // Ruiz"): an alias or the name keeps its key, spelled as a remaining record spells it.
    const spelled = (n: string) => (used.includes(n) ? n : used.find((u) => nameKey(u) === nameKey(n)));
    let changed = false;
    for (const a of db.prepare('SELECT alias_key, alias FROM entity_aliases WHERE entity_id = ?').all(id) as { alias_key: string; alias: string }[]) {
      if (!keys.has(a.alias_key)) changed = db.prepare('DELETE FROM entity_aliases WHERE entity_id = ? AND alias_key = ?').run(id, a.alias_key).changes > 0 || changed;
      else if (spelled(a.alias) !== a.alias) changed = db.prepare('UPDATE entity_aliases SET alias = ? WHERE entity_id = ? AND alias_key = ?').run(spelled(a.alias)!, id, a.alias_key).changes > 0 || changed;
    }
    const name = spelled(e.name) ?? used[0]!;
    const noteNames = JSON.stringify((JSON.parse(e.note_names || '[]') as string[]).filter((n) => keys.has(nameKey(n))));
    changed ||= name !== e.name || noteNames !== (e.note_names || '[]');
    // A changed name or alias is a new version of the entry: an editor opened before it (updateEntity's updated_at check)
    // is refused rather than saving the deleted spelling back as the owner's own (QC347-2).
    if (changed) db.prepare('UPDATE entities SET name = ?, note_names = ?, updated_at = ? WHERE id = ?').run(name, noteNames, nowIso(), id);
  }
}

/** Mentions a principal may read (record and result), as SQL on m (entity_mentions). */
function mentionFilter(principal?: Principal): { sql: string; args: unknown[] } {
  // For everyone, the owner included: the record isn't being deleted, and the reading the mention came from (if any) isn't
  // rejected or being deleted (a person or role a rejected reading made up is shown nowhere).
  const live = `EXISTS (SELECT 1 FROM records s WHERE s.id = m.record_id AND s.lifecycle_state NOT IN ('deleted', 'deletion_pending'))
    AND (m.result_record_id IS NULL OR EXISTS (SELECT 1 FROM records rr0 WHERE rr0.id = m.result_record_id AND rr0.review_state <> 'rejected' AND rr0.lifecycle_state NOT IN ('deleted', 'deletion_pending')))`;
  if (!principal) return { sql: live, args: [] };
  const sr = readFilter(principal, 's2');
  const rr = readFilter(principal, 'r2');
  return {
    sql: `${live} AND EXISTS (SELECT 1 FROM records s2 WHERE s2.id = m.record_id AND ${sr.sql})
      AND EXISTS (SELECT 1 FROM records r2 WHERE r2.id = m.result_record_id AND r2.review_state <> 'rejected' AND ${rr.sql})`,
    args: [...sr.args, ...rr.args],
  };
}

export interface EntitySummary {
  id: string;
  kind: EntityKind;
  name: string;
  mentions: number;
  last_seen: string | null;
  roles: string | null;
}

/**
 * The names of an entity a principal may see: those used by mentions it may read (older mentions,
 * stored before names were, count for each alias their quote contains). The entity's own name, the
 * owner's aliases and names from merged entities show only where such a mention supports them.
 */
function visibleNames(db: DB, entityId: string, principal: Principal): string[] {
  const f = mentionFilter(principal);
  // The names each readable mention's record used (all of them, entity_mention_names), and the mention's own.
  const rows = db
    .prepare(
      `SELECT n.name, n.quote FROM entity_mention_names n JOIN entity_mentions m ON m.entity_id = n.entity_id AND m.record_id = n.record_id WHERE m.entity_id = ? AND ${f.sql}
       UNION ALL SELECT m.name, m.quote FROM entity_mentions m WHERE m.entity_id = ? AND ${f.sql}`,
    )
    .all(entityId, ...f.args, entityId, ...f.args) as { name: string | null; quote: string }[];
  const aliases = (db.prepare('SELECT alias FROM entity_aliases WHERE entity_id = ?').all(entityId) as { alias: string }[]).map((a) => a.alias);
  const names = new Map<string, string>();
  for (const r of rows) {
    if (r.name) {
      if (!names.has(nameKey(r.name))) names.set(nameKey(r.name), r.name);
      continue;
    }
    // Spelled as the readable quote spells it: the alias itself may be a denied record's spelling ("Mrs. Ana Ruiz").
    for (const a of aliases) {
      const k = nameKey(a);
      if (names.has(k)) continue;
      const s = spelledIn(r.quote, k);
      if (s) names.set(k, s);
    }
  }
  return [...names.values()];
}

/**
 * What a principal sees an entity called: as a readable mention spells it. Matching the entity's own name by its key
 * (honorifics and case folded) picks which readable spelling, but never discloses the entity's own spelling, which a
 * denied record may have given ("Mrs. Ana Ruiz" where readable records say "Ana Ruiz"). Null if none is readable.
 */
function shownName(e: { name: string }, names: string[]): string | null {
  if (!names.length) return null;
  return names.find((n) => nameKey(n) === nameKey(e.name)) ?? names[0]!;
}

/** People and organizations, most mentioned first; with q, those whose name or an alias matches. */
export function listEntities(db: DB, opts: { q?: string | undefined; kind?: EntityKind | undefined; limit?: number | undefined }, reader: Reader): EntitySummary[] {
  const principal = readerPrincipal(reader);
  const f = mentionFilter(principal);
  const where: string[] = [];
  const args: unknown[] = [];
  if (opts.kind) (where.push('e.kind = ?'), args.push(opts.kind));
  // Names and aliases match in SQL (for apps and bots also the names their mentions used, then only
  // the names they may see count, below): the match comes before any limit.
  if (opts.q?.trim()) {
    where.push(
      principal
        ? "(EXISTS (SELECT 1 FROM entity_aliases a WHERE a.entity_id = e.id AND instr(a.alias_key, ?) > 0) OR EXISTS (SELECT 1 FROM entity_mention_names mq WHERE mq.entity_id = e.id AND instr(tb_namekey(mq.name), ?) > 0) OR EXISTS (SELECT 1 FROM entity_mentions mq2 WHERE mq2.entity_id = e.id AND instr(tb_namekey(mq2.name), ?) > 0))"
        : 'EXISTS (SELECT 1 FROM entity_aliases a WHERE a.entity_id = e.id AND instr(a.alias_key, ?) > 0)',
    );
    args.push(nameKey(opts.q), ...(principal ? [nameKey(opts.q), nameKey(opts.q)] : []));
  }
  const limit = Math.min(opts.limit ?? 100, 500);
  if (!principal) {
    // The owner also sees entries they edited that nothing live mentions any more (pruneEntities keeps them).
    return db
      .prepare(
        `SELECT e.id, e.kind, e.name, COUNT(m.record_id) AS mentions, MAX(s.updated_at) AS last_seen, group_concat(DISTINCT m.role) AS roles
         FROM entities e LEFT JOIN entity_mentions m ON m.entity_id = e.id AND ${f.sql} LEFT JOIN records s ON s.id = m.record_id
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         GROUP BY e.id HAVING COUNT(m.record_id) > 0 OR e.owner_set = 1 ORDER BY mentions DESC, last_seen DESC, e.id LIMIT ?`,
      )
      .all(...f.args, ...args, limit) as EntitySummary[];
  }
  const page = db.prepare(
    `SELECT e.id, e.kind, e.name, COUNT(m.record_id) AS mentions, MAX(s.updated_at) AS last_seen,
       group_concat(DISTINCT m.role) AS roles -- only from the mentions the caller may read
     FROM entities e JOIN entity_mentions m ON m.entity_id = e.id JOIN records s ON s.id = m.record_id
     WHERE ${[...where, f.sql].join(' AND ')}
     GROUP BY e.id ORDER BY mentions DESC, last_seen DESC, e.id LIMIT ? OFFSET ?`,
  );
  // Apps and bots: page through the candidates until enough have a name the caller may see.
  const q = opts.q?.trim() ? nameKey(opts.q) : '';
  const out: EntitySummary[] = [];
  for (let offset = 0; out.length < limit; offset += 1000) {
    const rows = page.all(...args, ...f.args, 1000, offset) as EntitySummary[];
    for (const r of rows) {
      const names = visibleNames(db, r.id, principal);
      const name = shownName(r, names);
      if (!name || (q && !names.some((n) => nameKey(n).includes(q)))) continue;
      out.push({ ...r, name });
      if (out.length >= limit) break;
    }
    if (rows.length < 1000) break;
  }
  return out;
}
/**
 * The newest records an entity appears in that the reader may read: the citations for a list entry, so what the list
 * says (a role, how often) can be checked (a review found the list uncited).
 */
export function citedRecords(db: DB, entityId: string, reader: Reader, n = 3): string[] {
  const f = mentionFilter(readerPrincipal(reader));
  return (
    db
      .prepare(`SELECT m.record_id FROM entity_mentions m JOIN records s ON s.id = m.record_id WHERE m.entity_id = ? AND ${f.sql} GROUP BY m.record_id ORDER BY MAX(s.updated_at) DESC, m.record_id LIMIT ?`)
      .all(entityId, ...f.args, n) as { record_id: string }[]
  ).map((r) => r.record_id);
}

export interface EntityDetail extends EntityRow {
  aliases: string[];
  mentions: { record_id: string; title: string; type: string; project: string | null; role: string | null; organization: string | null; quote: string; at: string }[];
  projects: { project: string; n: number }[];
  related: { id: string; name: string; kind: EntityKind; shared: number }[];
}

/** One entity with its mentions (newest first), projects and the entities most often beside it. */
export function entityDetail(db: DB, id: string, reader: Reader): EntityDetail | undefined {
  const principal = readerPrincipal(reader);
  const e = db.prepare('SELECT * FROM entities WHERE id = ?').get(id) as EntityRow | undefined;
  if (!e) return undefined;
  const f = mentionFilter(principal);
  const mentions = db
    .prepare(
      `SELECT m.record_id, s.title, s.type, s.project, m.role, m.organization, m.quote, COALESCE(s.source_modified_at, s.source_created_at, s.created_at) AS at
       FROM entity_mentions m JOIN records s ON s.id = m.record_id WHERE m.entity_id = ? AND ${f.sql} ORDER BY at DESC LIMIT 200`,
    )
    .all(id, ...f.args) as EntityDetail['mentions'];
  if (principal && mentions.length === 0) return undefined; // nothing it may read mentions them
  // The owner's note is shown only to a reader who may read every record it cites.
  let note = e.note;
  // A note that ever held what an uncited TensorBank tool returned (note_private, add-only) is for the owner's own
  // unlimited apps only.
  if (principal && note && e.note_private === 1 && !readsPrivateContext(principal)) note = null;
  // Held (it cites a record released from a hold since: what it quotes may be unverified): the owner's only.
  if (principal && note && e.note_held === 1) note = null;
  if (principal && note) {
    const cr = readFilter(principal, 'cx');
    const hidden = db
      .prepare(`SELECT 1 FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM records cx WHERE cx.id = j.value AND ${cr.sql}) LIMIT 1`)
      .get(e.note_cites ?? '[]', ...cr.args);
    if (hidden) note = null;
  }
  const recordIds = JSON.stringify(mentions.map((m) => m.record_id));
  const projects = db
    .prepare("SELECT project, COUNT(*) AS n FROM records WHERE id IN (SELECT value FROM json_each(?)) AND project IS NOT NULL GROUP BY project ORDER BY n DESC LIMIT 10")
    .all(recordIds) as EntityDetail['projects'];
  const related = db
    .prepare(
      `SELECT e2.id, e2.name, e2.kind, COUNT(*) AS shared FROM entity_mentions m2 JOIN entities e2 ON e2.id = m2.entity_id
       WHERE m2.record_id IN (SELECT value FROM json_each(?)) AND m2.entity_id <> ? GROUP BY e2.id ORDER BY shared DESC LIMIT 8`,
    )
    .all(recordIds, id) as EntityDetail['related'];
  let name = e.name;
  let aliases = (db.prepare('SELECT alias FROM entity_aliases WHERE entity_id = ? ORDER BY alias').all(id) as { alias: string }[]).map((a) => a.alias).filter((a) => a !== e.name);
  let shownRelated = related;
  if (principal) {
    // Only names that mentions it may read support, for the entity and those beside it.
    const names = visibleNames(db, id, principal);
    const shown = shownName(e, names);
    if (!shown) return undefined;
    // A note naming the entity by a name this reader may not see (a merged duplicate's, say) is withheld.
    if (note) {
      const visible = new Set(names.map(nameKey));
      const text = ` ${nameKey(note)} `;
      const all = [e.name, ...(db.prepare('SELECT alias FROM entity_aliases WHERE entity_id = ?').all(id) as { alias: string }[]).map((a) => a.alias), ...(JSON.parse(e.note_names || '[]') as string[])];
      if (all.some((a) => nameKey(a) && !visible.has(nameKey(a)) && text.includes(` ${nameKey(a)} `))) note = null;
    }
    name = shown;
    aliases = names.filter((n) => n !== shown).sort();
    shownRelated = related.flatMap((r) => {
      const n = shownName(r, visibleNames(db, r.id, principal));
      return n ? [{ ...r, name: n }] : [];
    });
  }
  // An explicit shape: internal fields (the note's citations) are never returned.
  return {
    id: e.id,
    kind: e.kind,
    name,
    note,
    // The owner sees whether the note is held from their apps (and can release it after review); a connection doesn't.
    ...(principal ? {} : { note_held: e.note_held === 1 ? 1 : 0 }),
    owner_set: e.owner_set,
    created_at: e.created_at,
    updated_at: e.updated_at,
    aliases,
    mentions,
    projects,
    related: shownRelated,
  };
}

/**
 * Names a note may refer the entity by (add-only: entities.note_names): every name and alias it has
 * had while it had a note, the merged duplicates' too. A reader shown none of them by readable
 * mentions doesn't get a note containing one, whatever the alias list says now.
 */
function keepNoteNames(db: DB, id: string, extra: string[] = []): void {
  const row = db.prepare('SELECT name, note_names FROM entities WHERE id = ?').get(id) as { name: string; note_names: string } | undefined;
  if (!row) return;
  const aliases = (db.prepare('SELECT alias FROM entity_aliases WHERE entity_id = ?').all(id) as { alias: string }[]).map((a) => a.alias);
  const names = [...new Set([...(JSON.parse(row.note_names || '[]') as string[]), row.name, ...aliases, ...extra])];
  db.prepare('UPDATE entities SET note_names = ? WHERE id = ?').run(JSON.stringify(names), id);
}

/**
 * The owner has reviewed a held note (held when a record it cites was released from a lineage hold, or when a restore
 * couldn't match the entity) and releases it to their apps: only the hold goes; what it cites, private context and the
 * names it may use still bound who sees it. Refused if the entity changed since the owner looked (expectedUpdatedAt).
 */
export function releaseNoteHold(db: DB, id: string, expectedUpdatedAt: string): 'released' | 'not_found' | 'changed' {
  return db.transaction(() => {
    const e = db.prepare('SELECT updated_at FROM entities WHERE id = ?').get(id) as { updated_at: string } | undefined;
    if (!e) return 'not_found';
    if (e.updated_at !== expectedUpdatedAt) return 'changed';
    db.prepare('UPDATE entities SET note_held = 0, updated_at = ? WHERE id = ?').run(nowIso(), id);
    return 'released';
  })();
}

/**
 * An entry's own stored fields: its name, note, aliases and the names it kept for its note (keepNoteNames, QC334-1).
 * Shared with the stored-credential sweep (maintenance.ts), so it compares exactly what the save checks compare.
 */
export function entityFields(db: DB, id: string): string[] {
  const e = db.prepare('SELECT name, note, note_names FROM entities WHERE id = ?').get(id) as { name: string; note: string | null; note_names: string | null } | undefined;
  if (!e) return [];
  const aliases = (db.prepare('SELECT alias FROM entity_aliases WHERE entity_id = ?').all(id) as { alias: string }[]).map((a) => a.alias);
  let kept: string[] = [];
  try {
    const parsed = JSON.parse(e.note_names || '[]') as unknown;
    if (Array.isArray(parsed)) kept = parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    /* unreadable: nothing kept */
  }
  return [...new Set([e.name, ...(e.note ? [e.note] : []), ...aliases, ...kept])];
}

/** Credentials formed by a field of one set followed by a field of the other, either way round (secrets.ts). */
function across2(a: string[], b: string[]): string[] {
  return findSecretsBetween(a, b);
}

/**
 * The entry as stored (inside the writing transaction), as its detail shows it: its own fields, and each of its
 * mentions (name, role, organization, quote, the names and quotes the record used) on its own and with the entry's
 * fields (QC338-1: the owner's note and a role a reading gave are shown together). A credential throws, undoing the
 * writes. Mentions' fields are taken once each (many mentions repeat the same role or name).
 */
function refuseStoredEntityCredential(
  db: DB,
  id: string,
  As: new (message: string) => Error,
  opts: { also?: string[]; ownBefore: string[]; sharedRecords?: string[] },
): void {
  const found = new Set<string>(opts.also ?? []);
  try {
    // Only what is new is compared (QC341-2, QC342-2): what the entry held before was checked against itself and its
    // mentions when it arrived, so the fields this change adds are read with each other, with every field it kept, and
    // with every mention. Each comparison is bounded; one too large refuses the change.
    const own = entityFields(db, id);
    const before = new Set(opts.ownBefore);
    const fresh = own.filter((x) => !before.has(x));
    const kept = own.filter((x) => before.has(x));
    if (fresh.length) {
      for (const s of findSecretsAcross(fresh)) found.add(s);
      for (const s of across2(fresh, kept)) found.add(s);
      for (const s of across2(fresh, mentionStrings(db, id))) found.add(s);
    }
    // A merge combines the two entries' mentions of a record both mentioned into one: those are read again.
    for (const s of mentionCredential(db, id, opts.sharedRecords ?? [])) found.add(s);
  } catch (err) {
    if (err instanceof TooManyToCheck) throw new As('This entry has too many names or mentions to check the change against at once; nothing was changed.');
    throw err;
  }
  if (found.size) throw new As(`This entry would contain ${[...found].join(' and ')}. Remove it and save again.`);
}

/**
 * The distinct fields of an entry's mentions (names, roles, organizations, quotes, and the names and quotes each record
 * used), but those of one record (a reading about to replace that record's mentions). Shared with the stored-credential
 * sweep (maintenance.ts).
 */
export function mentionStrings(db: DB, id: string, exceptRecord: string | null = null): string[] {
  const out = new Set<string>();
  for (const m of db.prepare('SELECT name, role, organization, quote FROM entity_mentions WHERE entity_id = ? AND record_id IS NOT ?').all(id, exceptRecord) as { name: string | null; role: string | null; organization: string | null; quote: string }[]) {
    for (const v of [m.name, m.role, m.organization, m.quote]) if (v) out.add(v);
  }
  for (const n of db.prepare('SELECT name, quote FROM entity_mention_names WHERE entity_id = ? AND record_id IS NOT ?').all(id, exceptRecord) as { name: string; quote: string }[]) (out.add(n.name), out.add(n.quote));
  return [...out];
}

/** The owner's edit: rename, note, aliases. The entity is then kept even with no mentions. */
export function updateEntity(
  db: DB,
  id: string,
  patch: { name?: string | undefined; note?: string | null | undefined; aliases?: string[] | undefined; expectedUpdatedAt?: string | undefined },
): EntityRow | 'changed' | undefined {
  const now = nowIso();
  return db.transaction(() => {
    const e = db.prepare('SELECT * FROM entities WHERE id = ?').get(id) as EntityRow | undefined;
    if (!e) return undefined;
    // An editor opened before a change (a merge adding the other's note, an edit in another tab) saves nothing over it.
    if (patch.expectedUpdatedAt !== undefined && patch.expectedUpdatedAt !== e.updated_at) return 'changed' as const;
    const ownBefore = entityFields(db, id); // checked against its mentions already: only what this edit adds is compared
    keepNoteNames(db, id); // the names it has before this edit
    const name = patch.name !== undefined ? norm(patch.name).slice(0, PEOPLE_LIMITS.nameMax) || e.name : e.name;
    const note = patch.note === undefined ? e.note : patch.note?.trim().slice(0, PEOPLE_LIMITS.noteMax) || null;
    // Records the note cites bound who may see it (add only).
    // Every record id it names, existing or not: one not here (a bank restored from before it) must bound the note too, so
    // the read check (a cited record the reader may read) withholds it until that record is there and readable.
    const cites = [...new Set([...(JSON.parse(e.note_cites ?? '[]') as string[]), ...recordIdsIn(`${name}\n${note ?? ''}`)])];
    // And an uncited tool's output marks it private (add only: a later edit removing the tool's name may keep what it said).
    const priv = e.note_private === 1 || callsUncitedTool(`${name}\n${note ?? ''}`) ? 1 : 0;
    db.prepare('UPDATE entities SET name = ?, note = ?, note_cites = ?, note_private = ?, owner_set = 1, updated_at = ? WHERE id = ?').run(name, note, JSON.stringify(cites), priv, now, id);
    const names = [name, ...(patch.aliases ?? [])].map(norm).filter((a) => a && nameKey(a));
    for (const a of names) {
      // An alias another entity already has is left with it (merge them instead); one of its own takes the spelling given.
      db.prepare(
        `INSERT INTO entity_aliases (kind, alias_key, alias, entity_id) VALUES (?, ?, ?, ?)
         ON CONFLICT (kind, alias_key) DO UPDATE SET alias = excluded.alias WHERE entity_aliases.entity_id = excluded.entity_id`,
      ).run(e.kind, nameKey(a), a.slice(0, PEOPLE_LIMITS.nameMax), id);
    }
    if (patch.aliases !== undefined) {
      const keep = new Set(names.map(nameKey));
      for (const row of db.prepare('SELECT alias_key FROM entity_aliases WHERE entity_id = ?').all(id) as { alias_key: string }[]) {
        if (!keep.has(row.alias_key)) db.prepare('DELETE FROM entity_aliases WHERE entity_id = ? AND alias_key = ?').run(id, row.alias_key);
      }
    }
    // The entry as stored now (its name, note and every alias it kept, as spelled), read together: a name in one field
    // and its value in another is a credential, refused as one in either is; the throw undoes the edit (QC331-1, QC332-1,
    // QC333-1: checked after the writes, so whatever spelling the table keeps is what is read).
    if (name !== e.name || note !== e.note || patch.aliases !== undefined) refuseStoredEntityCredential(db, id, RecordError, { ownBefore });
    return db.prepare('SELECT * FROM entities WHERE id = ?').get(id) as EntityRow;
  })();
}

/**
 * Mentions stored before they kept their name (name NULL): the entity's aliases their quote contains
 * are recorded as the names the record used (entity_mention_names), as visibleNames would infer them,
 * so a merge (which then changes the aliases) can't lose them.
 */
export function materializeLegacyNames(db: DB, entityId: string): void {
  const aliases = (db.prepare('SELECT alias FROM entity_aliases WHERE entity_id = ?').all(entityId) as { alias: string }[]).map((a) => a.alias);
  const add = db.prepare('INSERT OR IGNORE INTO entity_mention_names (entity_id, record_id, name, quote) VALUES (?, ?, ?, ?)');
  for (const m of db.prepare('SELECT record_id, quote FROM entity_mentions WHERE entity_id = ? AND name IS NULL').all(entityId) as { record_id: string; quote: string }[]) {
    for (const a of aliases) {
      const s = spelledIn(m.quote, nameKey(a));
      if (s) add.run(entityId, m.record_id, s, m.quote);
    }
  }
}

/** Merges `from` into `into` (same kind): mentions and aliases move, `from` goes. */
export function mergeEntities(db: DB, from: string, into: string): boolean {
  if (from === into) return false;
  const a = db.prepare('SELECT kind FROM entities WHERE id = ?').get(from) as { kind: string } | undefined;
  const b = db.prepare('SELECT kind FROM entities WHERE id = ?').get(into) as { kind: string } | undefined;
  if (!a || !b || a.kind !== b.kind) return false;
  db.transaction(() => {
    // Each side's mentions read with the other's (QC339-1: shown together once merged; each side's own were checked as
    // they arrived). Before anything moves.
    // And the kept entry's own fields with the mentions it gains (its new fields, from the other side, are compared with
    // every mention after the writes). Too many to check refuses the merge: nothing changes (QC341-2).
    const ownInto = entityFields(db, into);
    // Records both mention: their two mentions become one (role and organization combined), read again after.
    const sharedRecords = (
      db.prepare('SELECT a.record_id FROM entity_mentions a JOIN entity_mentions b ON b.record_id = a.record_id AND b.entity_id = ? WHERE a.entity_id = ?').all(into, from) as { record_id: string }[]
    ).map((r) => r.record_id);
    let acrossSides: string[];
    try {
      const fromStrings = mentionStrings(db, from);
      acrossSides = [...across2(fromStrings, mentionStrings(db, into)), ...across2(ownInto, fromStrings)];
    } catch (err) {
      if (err instanceof TooManyToCheck) throw new MergeError('These entries have too many mentions to check together at once; nothing was changed.');
      throw err;
    }
    // The duplicate's note is kept: added to the other's (with what it cites), never lost.
    const notes = db.prepare('SELECT id, name, note, note_cites FROM entities WHERE id IN (?, ?)').all(from, into) as { id: string; name: string; note: string | null; note_cites: string | null }[];
    const src = notes.find((n) => n.id === from);
    const dst = notes.find((n) => n.id === into);
    if (src?.note) {
      // Not attributed by name: the duplicate's name may be one some readers mayn't see (visibleNames).
      const merged = dst?.note ? `${dst.note}\n\nFrom a merged entry: ${src.note}` : src.note;
      // Too long together: refused before anything changes (the only copy of the note is never cut).
      if (merged.length > PEOPLE_LIMITS.noteMax) throw new MergeError(`Together their notes would be ${merged.length} characters (at most ${PEOPLE_LIMITS.noteMax}). Shorten one first.`);
      const cites = [...new Set([...(JSON.parse(dst?.note_cites || '[]') as string[]), ...(JSON.parse(src.note_cites || '[]') as string[])])];
      db.prepare('UPDATE entities SET note = ?, note_cites = ? WHERE id = ?').run(merged, JSON.stringify(cites), into);
    }
    // Private either way stays private (add only).
    db.prepare('UPDATE entities SET note_private = MAX(note_private, (SELECT note_private FROM entities WHERE id = ?)), note_held = MAX(note_held, (SELECT note_held FROM entities WHERE id = ?)) WHERE id = ?').run(from, from, into);
    db.prepare(
      `INSERT INTO entity_mentions (entity_id, record_id, result_record_id, role, organization, quote, created_at, name)
       SELECT ?, record_id, result_record_id, role, organization, quote, created_at, name FROM entity_mentions WHERE entity_id = ? ON CONFLICT (entity_id, record_id) DO UPDATE SET
         role = COALESCE(entity_mentions.role, excluded.role), organization = COALESCE(entity_mentions.organization, excluded.organization)`,
    ).run(into, from);
    // The note names of both, and every name of the duplicate, stay with the merged entity.
    const srcNames = db.prepare('SELECT name, note_names FROM entities WHERE id = ?').get(from) as { name: string; note_names: string };
    const srcAliases = (db.prepare('SELECT alias FROM entity_aliases WHERE entity_id = ?').all(from) as { alias: string }[]).map((a) => a.alias);
    keepNoteNames(db, into, [...(JSON.parse(srcNames.note_names || '[]') as string[]), srcNames.name, ...srcAliases]);
    materializeLegacyNames(db, from);
    materializeLegacyNames(db, into);
    // Every name either was mentioned by, in each record, stays (a record naming both keeps both).
    db.prepare('INSERT OR IGNORE INTO entity_mention_names (entity_id, record_id, name, quote) SELECT ?, record_id, name, quote FROM entity_mention_names WHERE entity_id = ?').run(into, from);
    db.prepare('UPDATE OR IGNORE entity_aliases SET entity_id = ? WHERE entity_id = ?').run(into, from);
    db.prepare('DELETE FROM entities WHERE id = ?').run(from); // its leftover mentions and aliases cascade
    db.prepare('DELETE FROM entity_not_duplicates WHERE a = ? OR b = ?').run(from, from);
    db.prepare('UPDATE entities SET owner_set = 1, updated_at = ? WHERE id = ?').run(nowIso(), into);
    // The merged entry as stored (its name, merged note, every alias kept), read together: a credential across them undoes
    // the merge, as an edit making it would be refused (QC332-2). With its mentions, whose roles and organizations a merge
    // combines where both were mentioned in one record (QC337-2), each also read with the entry's fields (QC338-1).
    refuseStoredEntityCredential(db, into, MergeError, { also: acrossSides, ownBefore: ownInto, sharedRecords });
  })();
  return true;
}

// Duplicate suggestions (Build 4). Records name the same person or organization in different ways ("North Ridge
// Builders Group", "NR Builders"; "Tom" and "Tom Barker"; "Jon Smith" and "John Smith"); each spelling an extraction
// hadn't seen became its own entry. Pairs that look like one are suggested to the owner, who merges them or says they
// aren't the same (entity_not_duplicates), and isn't asked again.

/** Words that don't tell organizations apart, beyond those nameKey already drops. */
const ORG_FILLER = new Set(['group', 'company', 'companies', 'corporation', 'incorporated', 'limited', 'holdings', 'lp', 'llp', 'pllc', 'pc', 'na', 'and', 'of']);

export type DuplicateReason = 'same_name' | 'acronym' | 'part_of_name' | 'spelling';

export interface DuplicateCandidate {
  /** The entry to keep (the more mentioned) and the one to merge into it. */
  keep: { id: string; name: string; mentions: number };
  merge: { id: string; name: string; mentions: number };
  kind: EntityKind;
  reason: DuplicateReason;
  /** The two names that matched (the entries' own, or an alias). */
  names: [string, string];
}

/** The words a name is compared by: nameKey's, without filler (organizations) or lone initials (people). */
function compareWords(kind: string, name: string): string[] {
  const words = nameKey(name).split(' ').filter(Boolean);
  const kept = kind === 'organization' ? words.filter((w) => !ORG_FILLER.has(w)) : words.filter((w) => w.length > 1);
  return kept.length ? kept : words;
}

/** Edit distance, stopping early once it passes `max`. */
function within(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, cur[j]!);
    }
    if (best > max) return false;
    prev = cur;
  }
  return prev[b.length]! <= max;
}

/** How two spellings of a name match, if they look like one (strongest first). */
function nameMatch(kind: string, a: string[], b: string[]): DuplicateReason | null {
  const ja = a.join(' ');
  const jb = b.join(' ');
  if (ja === jb) return 'same_name';
  if (kind === 'organization') {
    // "NR Builders" and "North Ridge Builders": one's word is the initials of a run of the other's, the rest the same.
    const acr = (x: string[], y: string[]): boolean => {
      for (let i = 0; i < x.length; i++) {
        const w = x[i]!;
        if (w.length < 2 || w.length > 6) continue;
        for (let s = 0; s + w.length <= y.length; s++) {
          const run = y.slice(s, s + w.length);
          if (run.map((t) => t[0]).join('') !== w) continue;
          const restX = [...x.slice(0, i), ...x.slice(i + 1)].join(' ');
          const restY = [...y.slice(0, s), ...y.slice(s + w.length)].join(' ');
          if (restX === restY) return true;
        }
      }
      return false;
    };
    if (acr(a, b) || acr(b, a)) return 'acronym';
  }
  // One name is the start of the other ("Tom" / "Tom Barker"; "Acme" / "Acme Builders"), never just a shared surname.
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length < long.length && short.every((w, i) => long[i] === w) && short.join('').length >= 3) return 'part_of_name';
  // A misspelling: the same words but one, which differs by a letter (by two in a long word).
  if (a.length === b.length && ja.length >= 6) {
    let diff = 0;
    for (let i = 0; i < a.length && diff < 2; i++) {
      if (a[i] === b[i]) continue;
      diff++;
      const len = Math.max(a[i]!.length, b[i]!.length);
      if (len < 4 || !within(a[i]!, b[i]!, len >= 8 ? 2 : 1)) diff = 2;
    }
    if (diff === 1) return 'spelling';
  }
  return null;
}

const REASON_RANK: Record<DuplicateReason, number> = { same_name: 0, acronym: 1, spelling: 2, part_of_name: 3 };

/**
 * People and organizations that look like the same one under two entries, for the owner to merge or dismiss. Only
 * entries something live mentions (or the owner edited) are compared, each by its name and aliases; candidates come
 * from shared words and initials, so the whole list is never compared pairwise. A short name that is the start of
 * several others ("Tom": "Tom Barker", "Tom Ruiz") is ambiguous and not suggested.
 */
export function duplicateCandidates(db: DB, limit = 30): DuplicateCandidate[] {
  // As the People list counts them (the owner's view): mentions in records not being deleted, from readings not rejected
  // (QC331-2: an entry only a rejected reading made up is shown nowhere, so it isn't suggested either).
  const f = mentionFilter();
  const entities = db
    .prepare(
      `SELECT e.id, e.kind, e.name, (SELECT COUNT(*) FROM entity_mentions m WHERE m.entity_id = e.id AND ${f.sql}) AS mentions FROM entities e
        WHERE e.owner_set = 1 OR EXISTS (SELECT 1 FROM entity_mentions m WHERE m.entity_id = e.id AND ${f.sql})`,
    )
    .all() as { id: string; kind: EntityKind; name: string; mentions: number }[];
  const byId = new Map(entities.map((e) => [e.id, e]));
  const spellings = new Map<string, { name: string; words: string[] }[]>();
  for (const e of entities) spellings.set(e.id, [{ name: e.name, words: compareWords(e.kind, e.name) }]);
  for (const a of db.prepare('SELECT entity_id, alias FROM entity_aliases').all() as { entity_id: string; alias: string }[]) {
    const e = byId.get(a.entity_id);
    const list = spellings.get(a.entity_id);
    if (!e || !list) continue;
    const words = compareWords(e.kind, a.alias);
    if (!list.some((s) => s.words.join(' ') === words.join(' '))) list.push({ name: a.alias, words });
  }
  // Blocks: entries sharing a word, or whose word is another's initials. Words shared by very many entries ("john")
  // don't block (their pairs still meet on another word).
  const blocks = new Map<string, Set<string>>();
  const put = (k: string, id: string) => {
    let s = blocks.get(k);
    if (!s) blocks.set(k, (s = new Set()));
    s.add(id);
  };
  for (const e of entities) {
    for (const s of spellings.get(e.id)!) {
      for (const w of s.words) put(`${e.kind}:${w}`, e.id);
      if (e.kind === 'organization' && s.words.length > 1) for (let i = 0; i + 2 <= s.words.length; i++) for (let n = 2; n <= Math.min(6, s.words.length - i); n++) put(`${e.kind}:${s.words.slice(i, i + n).map((w) => w[0]).join('')}`, e.id);
      // A one-word name misspelt shares no word; its first letters are a coarse block for one.
      if (s.words.length === 1 && s.words[0]!.length >= 6) put(`${e.kind}:~${s.words[0]!.slice(0, 3)}`, e.id);
    }
  }
  const dismissed = new Set((db.prepare('SELECT a, b FROM entity_not_duplicates').all() as { a: string; b: string }[]).map((d) => `${d.a} ${d.b}`));
  const found = new Map<string, DuplicateCandidate>();
  const prefixOf = new Map<string, Set<string>>(); // short-name entry → the entries it is the start of
  const seen = new Set<string>();
  for (const ids of blocks.values()) {
    if (ids.size < 2 || ids.size > 60) continue;
    const list = [...ids];
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const [x, y] = list[i]! < list[j]! ? [list[i]!, list[j]!] : [list[j]!, list[i]!];
        const key = `${x} ${y}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (dismissed.has(key)) continue;
        const ex = byId.get(x)!;
        const ey = byId.get(y)!;
        let best: { reason: DuplicateReason; names: [string, string]; shortId: string } | null = null;
        for (const sx of spellings.get(x)!) {
          for (const sy of spellings.get(y)!) {
            const reason = nameMatch(ex.kind, sx.words, sy.words);
            if (reason && (!best || REASON_RANK[reason] < REASON_RANK[best.reason])) best = { reason, names: [sx.name, sy.name], shortId: sx.words.length < sy.words.length ? x : y };
          }
        }
        if (!best) continue;
        if (best.reason === 'part_of_name') {
          const longId = best.shortId === x ? y : x;
          let s = prefixOf.get(best.shortId);
          if (!s) prefixOf.set(best.shortId, (s = new Set()));
          s.add(longId);
        }
        const [keep, merge] = ex.mentions > ey.mentions || (ex.mentions === ey.mentions && ex.name.length >= ey.name.length) ? [ex, ey] : [ey, ex];
        found.set(key, {
          keep: { id: keep.id, name: keep.name, mentions: keep.mentions },
          merge: { id: merge.id, name: merge.name, mentions: merge.mentions },
          kind: ex.kind,
          reason: best.reason,
          names: keep.id === x ? best.names : [best.names[1], best.names[0]],
        });
      }
    }
  }
  const out = [...found.values()].filter((c) => {
    if (c.reason !== 'part_of_name') return true;
    // Ambiguous: the shorter name starts more than one other entry.
    return ![c.keep.id, c.merge.id].some((id) => (prefixOf.get(id)?.size ?? 0) > 1);
  });
  out.sort((a, b) => REASON_RANK[a.reason] - REASON_RANK[b.reason] || b.keep.mentions + b.merge.mentions - (a.keep.mentions + a.merge.mentions) || a.keep.id.localeCompare(b.keep.id));
  return out.slice(0, limit);
}

/** The owner says two entries are different people (or organizations): that pair isn't suggested again. */
export function dismissDuplicate(db: DB, a: string, b: string): boolean {
  if (a === b) return false;
  const n = (db.prepare('SELECT COUNT(*) AS n FROM entities WHERE id IN (?, ?)').get(a, b) as { n: number }).n;
  if (n !== 2) return false;
  const [x, y] = a < b ? [a, b] : [b, a];
  db.prepare('INSERT OR REPLACE INTO entity_not_duplicates (a, b, at) VALUES (?, ?, ?)').run(x, y, nowIso());
  return true;
}

import * as z from 'zod';
import { MAX_ARTIFACT_BYTES } from './artifacts.js';
import { REDACTABLE_MIME, isUtf8Text, redactOriginal } from './ingest.js';
import { RecordError, toInstant } from './records.js';
import { findSecretsAcross, findSecretsBetween, redactJsonValue, redactSecrets, redactTitleAndBody, TooManyToCheck } from './secrets.js';
import { ID_PATTERN } from './util.js';

// The package's contract (K, docs/package-format.md), shared by exporter.ts (which writes it) and packages.ts (which
// reads it back), so the two can't drift (CQ400-1):
//  - PACKAGE_COLUMNS: for each table a package draws on, every column is either carried or named as not carried, with
//    why (test/package-format.test.ts holds each table's columns to it, so a column added later is decided here);
//  - the row schemas a package's files are checked against as they are read (a damaged or hostile package is refused,
//    never written in part);
//  - the cleaners both sides apply: today's credential rules, each field and the fields shown together (QC400-1/2/4),
//    and the check an original passes to travel (QC400-3/5).

export const PACKAGE_FORMAT = 'tensorbank-package';
// 2 (QC401/QC402): tag exclusions, reading tasks, mention names and ISO times. A format-1 package (made by the builds of
// 3 Nov 2026 only) lacks what keeps those restrictions, so it is refused, not read with them assumed away (QC402-6).
export const PACKAGE_FORMAT_VERSION = 2;
export const PACKAGE_FORMAT_OLDEST = 2;

type Columns = { carried: readonly string[]; not: Record<string, string> };
const CONNECTIONS = 'connections are not carried (connect them again)';

export const PACKAGE_COLUMNS: Record<string, Columns> = {
  records: {
    carried: [
      'id', 'kind', 'type', 'title', 'project', 'source', 'source_ref', 'original_sha256', 'body_md', 'origin_kind', 'review_state', 'lifecycle_state',
      'owner_override', 'stale', 'pinned', 'importance', 'source_created_at', 'source_modified_at', 'observed_at', 'verified_at', 'created_at', 'updated_at',
      'lineage_blocked', 'source_project', 'source_project_known', 'project_owner_set', 'cites_changed', 'decay_class', 'valid_until', 'source_seen_modified_at',
      'source_began_at',
    ],
    not: {
      body_sha256: 'worked out from the body',
      current_revision_id: 'worked out from its revisions',
      revision_count: 'worked out from its revisions',
      origin_principal_id: CONNECTIONS,
      processing_state: 'set as the record is indexed here',
      is_fixture: 'demo records are not exported',
      device_id: 'devices are not carried',
    },
  },
  revisions: {
    carried: ['id', 'record_id', 'seq', 'title', 'body_md', 'original_sha256', 'origin_kind', 'note', 'applied', 'source_modified_at', 'created_at'],
    not: { body_sha256: 'worked out from the body', actor: `${CONNECTIONS}; recorded as the package` },
  },
  record_tags: { carried: ['record_id', 'tag', 'origin'], not: { created_at: 'set as imported' } },
  // Tags the owner removed, with each record (tag_exclusions), so a collector can't add one back (QC401-5).
  record_tag_exclusions: { carried: ['record_id', 'tag'], not: { created_at: 'set as imported' } },
  lineage_pending: { carried: ['record_id', 'reason', 'sha256', 'since'], not: {} },
  // Which task wrote each record (reading_tasks), so an earlier reading is still known as one (QC401-11).
  enrichments: {
    carried: ['record_id', 'task'],
    not: {
      id: 'AI work history is not carried',
      playbook_version: 'AI work history is not carried',
      playbook_sha256: 'AI work history is not carried',
      model_reported: 'AI work history is not carried',
      principal_id: CONNECTIONS,
      work_item_id: 'the work queue is not carried',
      created_at: 'AI work history is not carried',
    },
  },
  reading_provenance: { carried: ['record_id', 'task'], not: {} },
  edges: {
    carried: ['src_id', 'dst_id', 'rel', 'created_at', 'origin', 'confidence', 'evidence', 'resolved_at'],
    not: { id: 'a new id here', principal_id: CONNECTIONS },
  },
  commitments: {
    carried: [
      'id', 'kind', 'text', 'who', 'due_date', 'why', 'quote', 'source_record_id', 'result_record_id', 'project', 'status', 'owner_set', 'fingerprint', 'created_at',
      'updated_at', 'done_at', 'cites', 'extracted_who', 'extracted_due', 'extracted_known', 'private', 'held',
    ],
    not: {},
  },
  entities: { carried: ['id', 'kind', 'name', 'note', 'owner_set', 'created_at', 'updated_at', 'note_cites', 'note_names', 'note_private', 'note_held'], not: {} },
  // With their entity (entities.jsonl aliases), so its words are checked together.
  entity_aliases: { carried: ['alias', 'entity_id'], not: { kind: 'its entity’s kind', alias_key: 'worked out from the alias' } },
  entity_mentions: { carried: ['entity_id', 'record_id', 'result_record_id', 'role', 'organization', 'quote', 'created_at', 'name'], not: {} },
  // Every name a record used for an entity, with each mention (names), as people.ts finds them by (QC401-12).
  entity_mention_names: { carried: ['entity_id', 'record_id', 'name', 'quote'], not: {} },
  review_events: { carried: ['record_id', 'state', 'at'], not: { id: 'a new id here' } },
  project_aliases: { carried: ['alias', 'canonical', 'created_at'], not: { alias_folded: 'worked out from the alias' } },
  artifacts: { carried: ['sha256', 'mime', 'filename', 'created_at'], not: { size: 'worked out from the bytes', storage: 'this bank’s own file layout' } },
  // Held from bots as a whole on import (owner-only), since the proposal or bot they name isn't carried (QC400-6).
  brief_proposals: { carried: ['record_id'], not: { state: 'carried as a hold from bots', created_at: 'not carried', decided_at: 'not carried' } },
  lesson_scopes: { carried: ['record_id'], not: { principal_id: `${CONNECTIONS}; the lesson is held from every bot instead` } },
};

/** Limits on what a package may hold, so reading one is bounded however it was made (QC400-7). */
export const PACKAGE_LIMITS = {
  /** One entry of a data file. */
  partBytes: 64 << 20,
  /** All of the data files together, as unpacked (they are read into memory to be checked before anything is written). */
  dataBytes: 1536 << 20,
  /** Rows across the data files. */
  rows: 3_000_000,
  /** One original (as this bank stores them). */
  originalBytes: MAX_ARTIFACT_BYTES,
  /** All of the originals together. */
  originalsBytes: 32 * 1024 ** 3,
};

/** The extension an original is named with in a package, by its type (and the type an extension stands for). */
export const ORIGINAL_EXT: Record<string, string> = {
  'application/json': 'json',
  'application/x-ndjson': 'jsonl',
  'text/markdown': 'md',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'text/tab-separated-values': 'tsv',
};
export const EXT_MIME: Record<string, string> = Object.fromEntries(Object.entries(ORIGINAL_EXT).map(([m, e]) => [e, m]));

/**
 * Why an original can't travel in a package, or null if it can: only one today's rules can read (UTF-8 text or JSON of
 * a kind they handle) and find nothing in, read as the stored-text sweep reads it (format-aware: a table's credential
 * columns, JSON by value). Anything else can't be shown to be clean (QC400-3/5).
 */
export function originalWithheld(bytes: Buffer, mime: string): string | null {
  if (!REDACTABLE_MIME.test(mime) || !isUtf8Text(bytes)) return 'its type can’t be checked for credentials';
  try {
    return redactOriginal(bytes, mime).count ? 'it holds a credential' : null;
  } catch (err) {
    if (err instanceof RecordError) return 'it can’t be read to be checked';
    throw err;
  }
}

/** The MIME an original travels as: its own without parameters, as the package names it. */
export const originalMime = (mime: string) => mime.split(';')[0]!.trim().toLowerCase();

// Row schemas. Values as stored (flags 0 or 1); an unknown field is ignored; a missing or malformed one refuses the package.
const recId = z.string().regex(new RegExp(`^rec_${ID_PATTERN}$`));
const flag = z.union([z.literal(0), z.literal(1)]);
const text = (max = 10_000_000) => z.string().max(max);
const opt = <T extends z.ZodType>(t: T) => t.nullable().optional().transform((v) => v ?? null);
// Times stored as this bank stores them (records.ts toInstant: UTC, so text order is time order: QC401-9); a source's
// version times at nanosecond width, as ingestSourceItem orders versions by them.
// ISO 8601 as this bank writes times, in either case (a date alone, or a time with seconds, a fraction and an offset);
// anything else Date might read some other way is refused (QC402-5).
// A time always with its zone (without one, Date reads it in the server's own).
const ISO_TIME = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d{1,9})?)?(?:[Zz]|[+-]\d{2}:?\d{2}))?$/;
const dated = z.string().max(40).refine((s) => ISO_TIME.test(s) && !Number.isNaN(Date.parse(s)), 'a date');
const when = dated.transform((s) => toInstant(s)!);
const versionWhen = dated.transform((s) => toInstant(s, 9)!);
const origin = z.enum(['source', 'owner', 'ai', 'agent', 'system']);
const sha = z.string().regex(/^[0-9a-f]{64}$/);
const idList = z.array(z.string().max(200)).max(10_000);
// Ids as this bank makes them (commitments.ts cmt_ and a hash, people.ts ent_ and a ULID): nothing else is echoed back.
const CMT_ID = z.string().regex(/^cmt_[0-9a-z]{1,40}$/);
const ENTITY_ID = z.string().regex(/^ent_[0-9a-z]{1,40}$/);

export const RecordSchema = z.object({
  id: recId,
  kind: z.enum(['source', 'derived']),
  type: text(200),
  title: text(10_000),
  project: opt(text(500)),
  source: text(200),
  source_ref: opt(text(2_000)),
  original_sha256: opt(sha),
  body_md: text(),
  origin_kind: origin,
  review_state: z.enum(['unreviewed', 'suggested', 'confirmed', 'disputed', 'rejected']),
  lifecycle_state: z.enum(['active', 'superseded', 'archived']),
  owner_override: flag,
  stale: flag,
  pinned: flag,
  importance: z.number().min(0).max(1),
  source_created_at: opt(when),
  source_modified_at: opt(versionWhen),
  observed_at: opt(when),
  verified_at: opt(when),
  created_at: when,
  updated_at: when,
  lineage_blocked: flag,
  source_project: opt(text(500)),
  source_project_known: flag,
  project_owner_set: flag,
  cites_changed: flag,
  decay_class: opt(z.enum(['transient', 'ordinary', 'durable'])),
  valid_until: opt(when),
  source_seen_modified_at: opt(versionWhen),
  source_began_at: opt(when),
  tags: z.array(z.object({ tag: text(200), origin: z.enum(['source', 'rule', 'ai', 'owner']) })).max(1_000),
  lineage_pending: z.array(z.object({ reason: z.enum(['overflow', 'unread', 'legacy', 'unresolved']), sha256: z.string().max(64), since: when })).max(100_000),
  /** Tags the owner removed from it (record_tag_exclusions). */
  tag_exclusions: z.array(text(200)).max(1_000),
  /** Which tasks wrote it (enrichments, reading_provenance): an earlier commitments reading is known by it. */
  reading_tasks: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,39}$/)).max(50),
  /** Held from bots where it came from by what a package doesn't carry (a brief waiting for the owner, a lesson for one bot). */
  held_from_bots: z.boolean(),
  /** Who wrote it there (a connection's name): for reading only, never restored. */
  written_by: opt(text(200)),
});
export type PackageRecord = z.output<typeof RecordSchema>;

export const RevisionSchema = z.object({
  id: z.string().regex(new RegExp(`^rev_${ID_PATTERN}$`)),
  record_id: recId,
  seq: z.number().int().min(1),
  title: text(10_000),
  body_md: text(),
  original_sha256: opt(sha),
  origin_kind: origin,
  note: opt(text(10_000)),
  applied: flag,
  source_modified_at: opt(versionWhen),
  created_at: when,
});
export type PackageRevision = z.output<typeof RevisionSchema>;

export const EdgeSchema = z.object({
  src_id: recId,
  /** A record in the package, or 'missing' (one not in it). */
  dst_id: z.union([recId, z.literal('missing')]),
  rel: z.enum(['derived_from', 'cites', 'relates_to', 'supersedes', 'contradicts']),
  created_at: when,
  origin,
  confidence: opt(z.number().min(0).max(1)),
  evidence: opt(text(10_000)),
  resolved_at: opt(when),
});
export type PackageEdge = z.output<typeof EdgeSchema>;

export const CommitmentSchema = z.object({
  id: CMT_ID,
  kind: z.enum(['commitment', 'decision']),
  text: text(10_000),
  who: opt(text(500)),
  due_date: opt(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)),
  why: opt(text(10_000)),
  quote: text(10_000),
  source_record_id: recId,
  result_record_id: opt(recId),
  project: opt(text(500)),
  status: z.enum(['open', 'done', 'dropped']),
  owner_set: flag,
  fingerprint: opt(sha),
  created_at: when,
  updated_at: when,
  done_at: opt(when),
  cites: idList,
  extracted_who: opt(text(500)),
  extracted_due: opt(z.string().max(40)),
  extracted_known: flag,
  private: flag,
  held: flag,
});
export type PackageCommitment = z.output<typeof CommitmentSchema>;

export const EntitySchema = z.object({
  id: ENTITY_ID,
  kind: z.enum(['person', 'organization']),
  name: text(500),
  note: opt(text(100_000)),
  owner_set: flag,
  created_at: when,
  updated_at: when,
  note_cites: idList,
  note_names: z.array(text(500)).max(10_000),
  note_private: flag,
  note_held: flag,
  /** Its other names (an alias is the entity's kind's: entity_aliases.kind). */
  aliases: z.array(text(500)).max(1_000),
});
export type PackageEntity = z.output<typeof EntitySchema>;

export const MentionSchema = z.object({
  entity_id: ENTITY_ID,
  record_id: recId,
  result_record_id: opt(recId),
  role: opt(text(500)),
  organization: opt(text(500)),
  quote: text(10_000),
  created_at: when,
  name: opt(text(500)),
  /** Every name the record used for it, with its quote (entity_mention_names). */
  names: z.array(z.object({ name: text(500), quote: text(10_000) })).max(1_000),
});
export type PackageMention = z.output<typeof MentionSchema>;

export const ReviewEventSchema = z.object({ record_id: recId, state: z.enum(['unreviewed', 'suggested', 'confirmed', 'disputed', 'rejected']), at: when });
export const ProjectAliasSchema = z.object({ alias: text(500), canonical: opt(text(500)), created_at: when });
export const JobSchema = z.object({
  name: text(200),
  kind: z.enum(['ask', 'brief']),
  versions: z.array(z.object({ version: z.number().int().min(1), created_at: opt(when), definition: z.record(z.string(), z.unknown()) })).min(1).max(1_000),
});
export type PackageJob = z.output<typeof JobSchema>;
export const OriginalSchema = z.object({ sha256: sha, mime: z.string().max(200), filename: opt(text(1_000)), created_at: when });

/** A package that can't be read as one: refused whole. */
export class PackageDamaged extends RecordError {}

/** A row checked against its schema, or the package refused with where it is damaged. */
export function checked<T extends z.ZodType>(schema: T, row: unknown, where: string): z.output<T> {
  const r = schema.safeParse(row);
  if (r.success) return r.data;
  const issue = r.error.issues[0];
  throw new PackageDamaged(`The package is damaged: ${where}${issue?.path.length ? ` (${issue.path.join('.')})` : ''} isn’t as a package writes it.`);
}

// Cleaners: what a package may carry of a row by today's rules, applied by the exporter as it writes and by the importer
// as it reads (a package made by an older build, or by hand). Each field is redacted on its own; the fields shown
// together are then checked together, and a row whose credential only appears across them is withheld whole (it can't
// be cut apart and still mean what it said).

export type Cleaned<T> = { row: T; redacted: number } | { withheld: string };

/**
 * What checking fields together found (CQ402-3): a credential, or too many to compare in bounds (secrets.ts
 * TooManyToCheck), which withholds too (fail closed) but is said as such; any other failure is not a finding and goes on
 * as an error.
 */
type Finding = 'credential' | 'unchecked' | null;

function finding(check: () => string[]): Finding {
  try {
    return check().length ? 'credential' : null;
  } catch (err) {
    if (err instanceof TooManyToCheck) return 'unchecked';
    throw err;
  }
}

/** Whether fields together make a credential. */
const across = (fields: (string | null | undefined)[]): Finding => finding(() => findSecretsAcross(fields));

/** Why a row is withheld, for what was found in `what` (its words, its name and note…). */
const withheldFor = (f: Exclude<Finding, null>, what: string) => ({ withheld: f === 'unchecked' ? `${what} are too many to check against each other` : `${what} together hold a credential` });

function redactRest<T extends object>(row: T, count: { n: number }): T {
  return redactJsonValue(row, count) as T;
}

export function cleanRecord(r: PackageRecord): Cleaned<PackageRecord> {
  const red = redactTitleAndBody(r.title, r.body_md);
  const count = { n: red.title.count + red.body.count };
  const { title: _t, body_md: _b, ...rest } = r;
  const row = { ...redactRest(rest, count), title: red.title.text, body_md: red.body.text };
  // Its text with them too: a name ending the text and its value in a label is a credential (QC412-3).
  const f = across([row.title, row.body_md, row.type, row.project, row.source, row.source_ref, row.source_project, row.written_by, ...row.tags.map((t) => t.tag), ...row.tag_exclusions]);
  if (f) return withheldFor(f, 'its title, text and labels');
  return { row, redacted: count.n };
}

export function cleanRevision(v: PackageRevision): Cleaned<PackageRevision> {
  const red = redactTitleAndBody(v.title, v.body_md);
  const count = { n: red.title.count + red.body.count };
  let note = v.note === null ? null : redactSecrets(v.note);
  if (note) count.n += note.count;
  // A note completing a credential with the title or the text goes (the version itself stays: QC401-1).
  if (note && across([red.title.text, red.body.text, note.text])) {
    note = null;
    count.n++;
  }
  return { row: { ...v, title: red.title.text, body_md: red.body.text, note: note?.text ?? null }, redacted: count.n };
}

export function cleanEdge(e: PackageEdge): Cleaned<PackageEdge> {
  const count = { n: 0 };
  return { row: redactRest(e, count), redacted: count.n };
}

export function cleanCommitment(c: PackageCommitment): Cleaned<PackageCommitment> {
  const count = { n: 0 };
  const row = redactRest(c, count);
  const f = across([row.text, row.who, row.why, row.quote, row.extracted_who]);
  if (f) return withheldFor(f, 'its words');
  return { row, redacted: count.n };
}

/** Whether one set of fields followed by the other, either way round, makes a credential. */
const between = (a: (string | null | undefined)[], b: (string | null | undefined)[]): Finding =>
  finding(() => findSecretsBetween(a.filter((x): x is string => !!x), b.filter((x): x is string => !!x)));

/**
 * A person or organization with the mentions of it a package carries, as people.ts and the stored-text sweep read them
 * (QC401-1): its own words together (name, note, the names its note uses, its other names), each mention's together
 * (name, role, organization, quote, and every name and quote the record used), and each mention with the entry it is
 * shown under. An entry whose own words make a credential is withheld whole; a mention that makes one, alone or with
 * its entry, is left out.
 */
export function cleanPerson(e: PackageEntity, mentions: PackageMention[]): Cleaned<{ entity: PackageEntity; mentions: PackageMention[]; dropped: number }> {
  const count = { n: 0 };
  const entity = redactRest(e, count);
  const own = [entity.name, entity.note, ...entity.note_names, ...entity.aliases];
  const f = across(own);
  if (f) return withheldFor(f, 'its name, note and other names');
  const kept: PackageMention[] = [];
  let dropped = 0;
  for (const m0 of mentions) {
    const m = redactRest(m0, count);
    const words = [m.name, m.role, m.organization, m.quote, ...m.names.flatMap((n) => [n.name, n.quote])];
    if (across(words) || between(own, words)) dropped++;
    else kept.push(m);
  }
  return { row: { entity, mentions: kept, dropped }, redacted: count.n };
}

/** An original's listing: its type as one a package carries, its name redacted (QC401-2). */
export function cleanOriginalMeta(o: z.output<typeof OriginalSchema>): Cleaned<z.output<typeof OriginalSchema>> {
  const mime = originalMime(o.mime);
  if (!ORIGINAL_EXT[mime]) return { withheld: 'its type can’t be checked for credentials' };
  const name = o.filename === null ? null : redactSecrets(o.filename);
  return { row: { ...o, mime, filename: name?.text ?? null }, redacted: name?.count ?? 0 };
}

export function cleanProjectAlias(a: z.output<typeof ProjectAliasSchema>): Cleaned<z.output<typeof ProjectAliasSchema>> {
  const count = { n: 0 };
  const row = redactRest(a, count);
  const f = across([row.alias, row.canonical]);
  if (f) return withheldFor(f, 'the alias and its project');
  return { row, redacted: count.n };
}

type JobWords = { question?: unknown; project?: unknown; parameters?: unknown };
const jobWords = (d: JobWords): string[] => {
  const params = Array.isArray(d.parameters) ? (d.parameters as Record<string, unknown>[]) : [];
  return [d.question, d.project, ...params.flatMap((p) => [p?.name, p?.label, p?.default])].filter((x): x is string => typeof x === 'string');
};

/** A job with each version's words, and its name with each, checked together (as the stored-text sweep checks them). */
export function cleanJob(j: PackageJob): Cleaned<PackageJob> {
  const count = { n: 0 };
  const row = redactRest(j, count);
  for (const v of row.versions) {
    const f = across([row.name, ...jobWords(v.definition as JobWords)]);
    if (f) return withheldFor(f, 'its words');
  }
  return { row, redacted: count.n };
}

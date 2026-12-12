import { commitStaged, discardStaged, readArtifact, stageArtifact, type StagedArtifact } from './artifacts.js';
import { commitmentIdentity } from './commitments.js';
import type { Config } from './config.js';
import { foldCase, schemaVersion, type DB } from './db/db.js';
import { rescanPrivateContext } from './db/migrations.js';
import { importJob, JOB_LIMITS, planJobImport, type JobImport } from './jobs.js';
import { nameKey, spelledIn } from './names.js';
import {
  checked,
  cleanCommitment,
  cleanEdge,
  cleanOriginalMeta,
  cleanJob,
  cleanPerson,
  cleanProjectAlias,
  cleanRecord,
  cleanRevision,
  CommitmentSchema,
  EdgeSchema,
  EntitySchema,
  EXT_MIME,
  JobSchema,
  MentionSchema,
  OriginalSchema,
  originalWithheld,
  PACKAGE_FORMAT,
  PACKAGE_FORMAT_OLDEST,
  PACKAGE_FORMAT_VERSION,
  PACKAGE_LIMITS,
  PackageDamaged,
  ProjectAliasSchema,
  RecordSchema,
  ReviewEventSchema,
  RevisionSchema,
  type Cleaned,
  type PackageCommitment,
  type PackageEdge,
  type PackageEntity,
  type PackageJob,
  type PackageMention,
  type PackageRecord,
  type PackageRevision,
} from './package-format.js';
import { canonicalProject, citeFromOriginalText, citeIds, markLineageIncomplete, normalizeTags, OWNER_ONLY_TAG, RecordError, syncCitations } from './records.js';
import { recordIdsIn } from './textrefs.js';
import { indexRecord } from './search/indexer.js';
import { admitItem, ruleTags, sourceRule, type SourceRule } from './sources.js';
import { findSecretsAcross, findSecretsBetween, TooManyToCheck } from './secrets.js';
import { entityFields, mentionStrings } from './people.js';
import { openZipFile, type ZipEntry, type ZipReader } from './uploads/zip.js';
import { reviewTrust } from './work.js';
import { newId, nowIso, sha256hex } from './util.js';
import { squareOriginalRefused } from './square/originals.js'; // TensorSquare fork (docs/fork-ledger.md)

// Portable packages (K, docs/package-format.md): a TensorBank export (exporter.ts) brought into another bank: an empty
// one (a new install), or one with records of its own, ADD-ONLY: what the bank already has (a record by its id or its
// source item), anything deleted here, and records from a source turned off here are left out, and nothing already here
// is changed (its text, tags, links, people or review state). First a preview (what it holds, what is left out or
// changed, what it doesn't carry), then the import. Every row is
// checked against the package's contract (package-format.ts) and cleaned by today's credential rules as it is read, so
// a damaged, hostile or older package is refused or cleaned, never written as it came. Records keep their ids and their
// bookkeeping (what the owner edited, what is stale, what is held from apps or bots), with their revisions, links,
// commitments and decisions, people, review history, project aliases, originals and repeatable jobs (no grant, so none
// runs until given one). A backup restore (Operations → Restore) recovers a whole bank as it was.

export { PACKAGE_LIMITS };

export interface PackagePreview {
  /** It can be imported here (nothing blocking). */
  ok: boolean;
  /** empty: this bank has no records of its own; merge: it has, so only what isn't here is added. */
  mode: 'empty' | 'merge';
  /** The fingerprint of what this preview says will be imported (importPackage's `plan`). */
  plan: string;
  manifest: { format_version: number; schema_version: number; exported_at: string; originals: boolean } | null;
  counts: Record<string, number>;
  /** Why it can't be imported here. */
  blocking: string[];
  /** What will be left out or changed (said, not blocking). */
  conflicts: string[];
  not_included: string[];
  restore_note: string;
}

const NOT_INCLUDED = [
  'Credentials of any kind (redacted on the way out and again on the way in; a row or original that can’t be shown clean is left out).',
  'Connections and their sign-ins, and bots with their access rules: connect them again. What was held from one bot alone is held from every bot until you change it.',
  'Settings, schedules and their runs, and repeatable jobs’ grants: a job comes without one, so it runs only once you give it one.',
  'The work queue, AI work history and the audit log.',
  'The meaning index: rebuilt here from the records.',
];
const RESTORE_NOTE = 'A package carries what your bank knows. To bring back a whole bank as it was (connections, settings, history and all), restore a backup instead (Operations › Restore).';

/** The entries of a JSON-lines file, its parts in order (name, name.1, name.2, …). */
function parts(zip: ZipReader, name: string): ZipEntry[] {
  const part = new RegExp(`^${name.replace(/[.]/g, '\\.')}\\.(\\d+)$`);
  return zip.entries
    .filter((e) => e.name === name || part.test(e.name))
    .sort((a, b) => (a.name === name ? -1 : b.name === name ? 1 : Number(part.exec(a.name)![1]) - Number(part.exec(b.name)![1])));
}

/** Reads a package's data files within its budgets (QC400-7): rows across them all, as well as bytes. */
class Reader {
  rows = 0;
  constructor(readonly zip: ZipReader) {}
  /** Counts rows (nested ones too) against the budget. */
  charge(n: number): void {
    this.rows += n;
    if (this.rows > PACKAGE_LIMITS.rows) throw new PackageDamaged(`The package holds more than ${PACKAGE_LIMITS.rows.toLocaleString('en-US')} rows: too many to import at once.`);
  }
  async lines(name: string, each: (row: unknown, where: string) => void): Promise<void> {
    for (const e of parts(this.zip, name)) {
      const text = (await this.zip.read(e, PACKAGE_LIMITS.partBytes)).toString('utf8');
      const lines = text.split('\n');
      this.charge(lines.length);
      lines.forEach((line, i) => {
        if (line.trim()) each(parse(line, `${e.name} line ${i + 1}`), `${e.name} line ${i + 1}`);
      });
    }
  }
  async json(name: string): Promise<unknown> {
    const e = this.zip.entries.find((x) => x.name === name);
    if (!e) return null;
    return parse((await this.zip.read(e, PACKAGE_LIMITS.partBytes)).toString('utf8'), name);
  }
  rowsOf(list: unknown[]): unknown[] {
    this.charge(list.length);
    return list;
  }
}

function parse(text: string, where: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new PackageDamaged(`The package is damaged: ${where} isn’t valid JSON.`);
  }
}

interface Read {
  zip: ZipReader;
  mode: 'empty' | 'merge';
  /** A fingerprint of what would be imported and what is said about it (empty when nothing more is read). */
  plan: string;
  blocking: string[];
  conflicts: string[];
  manifest: { format_version: number; schema_version: number; exported_at: string; originals: boolean } | null;
  counts: Record<string, number>;
  data: {
    records: PackageRecord[];
    /** Records whose links to records not in the package mean what they rest on is gone (QC400-6). */
    blockedByMissing: Set<string>;
    revisions: PackageRevision[];
    edges: PackageEdge[];
    commitments: PackageCommitment[];
    entities: PackageEntity[];
    mentions: PackageMention[];
    reviews: { record_id: string; state: string; at: string }[];
    projects: { alias: string; canonical: string | null; created_at: string }[];
    jobs: JobImport[];
    /** Records whose versions don't end at what they show: the seq of the version to add for it (QC401-10). */
    showing: Map<string, number>;
    /** Jobs the plan refused (planJobImport), counted as left out. */
    jobsRefused: number;
    originals: { entry: ZipEntry; sha256: string; mime: string; filename: string | null; created_at: string }[];
    /** A person or organization of the package's joined to one here, and how it was matched. */
    joins: Join[];
    /** Records here as the package had them (by id: the text, hashed), for staleOnArrival. */
    presentSha: Map<string, string>;
    /** Derived records that arrive stale (staleOnArrival), and this bank's decisions as planned (decisionsOf). */
    stale: Set<string>;
    decisions: string;
  } | null;
}

/** A package's person or organization joined to an entry here (matchHere), checked again as it is written. */
interface Join {
  entity: { id: string; kind: string; name: string; aliases: string[] };
  target: string;
}

/**
 * What add-only leaves out (either mode: an empty bank can have deleted records too): a record deleted here (by its id,
 * or its source item's tombstone), a source item this bank already has, and what this bank's source rules wouldn't
 * take as it arrived (a source off or paused, a project it doesn't collect or excludes, too small: QC410-3); a derived
 * record of a source turned off.
 */
function herePlan(db: DB) {
  const deleted = db.prepare('SELECT 1 FROM deletions WHERE record_id = ?');
  const item = db.prepare(
    "SELECT lifecycle_state FROM records WHERE source = ? AND source_ref = ? AND kind = 'source' ORDER BY CASE WHEN lifecycle_state IN ('deleted', 'deletion_pending') THEN 0 ELSE 1 END LIMIT 1",
  );
  const rules = new Map<string, SourceRule>();
  const ruleOf = (source: string) => rules.get(source) ?? (rules.set(source, sourceRule(db, source)), rules.get(source)!);
  const count = { deleted: 0, collected: 0, rules: 0 };
  const why = (r: Pick<PackageRecord, 'id' | 'kind' | 'source' | 'source_ref' | 'project' | 'body_md'>): keyof typeof count | null => {
    if (deleted.get(r.id)) return 'deleted';
    if (r.kind === 'source' && r.source_ref) {
      const h = item.get(r.source, r.source_ref) as { lifecycle_state: string } | undefined;
      if (h) return h.lifecycle_state === 'deleted' || h.lifecycle_state === 'deletion_pending' ? 'deleted' : 'collected';
    }
    const rule = ruleOf(r.source);
    if (r.kind === 'source') return admitItem(rule, { project: canonicalProject(db, r.project), chars: r.body_md.length }).ok ? null : 'rules';
    return rule.mode === 'off' ? 'rules' : null;
  };
  return { why, count, ruleOf };
}

/**
 * The entry here a package's person or organization is (the same id, or one of its names as this bank keys it): it keeps
 * its entry as it is (name, note, aliases), and only the new records' mentions are added to it. Null: a new one.
 */
function matchHere(db: DB, e: { id: string; kind: string; name: string; aliases: string[] }): string | null {
  if (db.prepare('SELECT 1 FROM entities WHERE id = ?').get(e.id)) return e.id;
  const alias = db.prepare('SELECT entity_id FROM entity_aliases WHERE kind = ? AND alias_key = ?');
  for (const a of [e.name, ...e.aliases]) {
    const k = nameKey(a);
    const h = k ? (alias.get(e.kind, k) as { entity_id: string } | undefined) : undefined;
    if (h) return h.entity_id;
  }
  return null;
}

/**
 * Whether new mentions joining an entry here would form a credential shown with it: its fields and the mentions it keeps,
 * with the new ones (people.ts peopleCredential's rule, QC410-1). A check too large to finish counts as one.
 */
function formsCredential(db: DB, entityId: string, add: string[]): boolean {
  try {
    return findSecretsBetween([...entityFields(db, entityId), ...mentionStrings(db, entityId)], add).length > 0;
  } catch (err) {
    if (err instanceof TooManyToCheck) return true;
    throw err;
  }
}

/** A record's project here: merging, as this bank's aliases name it (one mapped to no project stays none: QC411-4). */
function destProject(db: DB, mode: 'empty' | 'merge', project: string | null): string | null {
  return mode === 'merge' ? canonicalProject(db, project) : project;
}

/** Keeps the items that pass, in place (no package-sized spread into a call: QC411-9). */
function compact<T>(list: T[], keep: (x: T) => boolean): void {
  let n = 0;
  for (const x of list) if (keep(x)) list[n++] = x;
  list.length = n;
}

/** Whether these strings together hold a credential; a check too large to finish counts as one (QC411-8). */
function crossCredential(strings: string[]): boolean {
  try {
    return findSecretsAcross(strings).length > 0;
  } catch (err) {
    if (err instanceof TooManyToCheck) return true;
    throw err;
  }
}

/**
 * Whether a record, as it will read here once this bank's project name and source rule's tags are applied, holds a
 * credential across its fields (cleanRecord checks it as the package has it: QC412-3, QC413-1).
 */
function finalCredential(db: DB, mode: 'empty' | 'merge', r: PackageRecord, ruleOf: (source: string) => SourceRule): boolean {
  const ruled = r.kind === 'source' ? normalizeTags(ruleTags(ruleOf(r.source))) : [];
  return crossCredential([r.title, r.body_md, r.type, destProject(db, mode, r.project) ?? '', r.source, r.source_ref ?? '', destProject(db, mode, r.source_project) ?? '', ...r.tags.map((t) => t.tag), ...ruled]);
}

/** What a record built on another depends on of it, as work.ts fingerprints an input. */
type InputFields = { title: string; body_md: string; review_state: string; project: string | null; type: string; source_created_at: string | null };

/**
 * A record as what is built on it reads it: its title and text (a title-only change counts: QC412-4), whether it is
 * confirmed, its project, type and date (as records_meta_changed and records_review_changed have it locally: QC413-2).
 */
const inputKey = (r: InputFields) =>
  // Its standing as work.ts reviewTrust reads it (standing, disputed, rejected: QC414-2) and whether it is confirmed.
  sha256hex(JSON.stringify([r.title, r.body_md, reviewTrust(r.review_state), r.review_state === 'confirmed', r.project ?? null, r.type, r.source_created_at ?? null]));

/**
 * The derived records coming in that rest on a record here whose title or text isn't what they were written from (or
 * can't be told: QC411-6), and those resting on them in turn: they come in stale, as they would be had the change
 * happened here. `packageSha` is each record here as the package had it (inputKey).
 */
function staleOnArrival(db: DB, mode: 'empty' | 'merge', records: PackageRecord[], edges: PackageEdge[], kept: Set<string>, packageSha: Map<string, string>): Set<string> {
  const rowHere = db.prepare('SELECT title, body_md, review_state, project, type, source_created_at FROM records WHERE id = ?');
  const rests = edges.filter((e) => e.rel === 'derived_from' || e.rel === 'cites');
  // A record coming in that this bank changes as it arrives (its project, through this bank's aliases: QC414-3) is a
  // changed input too.
  const moved = new Set(records.filter((r) => destProject(db, mode, r.project) !== r.project).map((r) => r.id));
  // Every record coming in that rests, however far through others coming in (sources as well as results: a conversation
  // citing a changed record carries that to a summary of it, QC413-3), on a record here that has changed.
  const changed = new Set<string>();
  for (const e of rests) {
    if (kept.has(e.dst_id)) {
      if (moved.has(e.dst_id)) changed.add(e.src_id);
      continue;
    }
    const row = rowHere.get(e.dst_id) as InputFields | undefined;
    if (!row || inputKey(row) !== packageSha.get(e.dst_id)) changed.add(e.src_id);
  }
  // Through what came in, however far (each pass adds at least one, or stops).
  for (let grew = changed.size > 0; grew; ) {
    grew = false;
    for (const e of rests) if (kept.has(e.dst_id) && changed.has(e.dst_id) && !changed.has(e.src_id)) (changed.add(e.src_id), (grew = true));
  }
  // Only a result is stale; a source says what it says.
  const derived = new Set(records.filter((r) => r.kind === 'derived').map((r) => r.id));
  return new Set([...changed].filter((id) => derived.has(id)));
}

/**
 * What this bank decides for what comes in, as one fingerprint (QC411-5): each record's project here, the tags its
 * source's rule gives it, which links rest on a record released from a hold here, and which records arrive stale. The
 * plan includes it, and the transaction works it out again.
 */
function decisionsOf(db: DB, mode: 'empty' | 'merge', records: PackageRecord[], edges: PackageEdge[], kept: Set<string>, stale: Set<string>): string {
  const ruleOf = herePlan(db).ruleOf;
  const released = db.prepare('SELECT 1 FROM lineage_releases WHERE record_id = ? LIMIT 1');
  return sha256hex(
    JSON.stringify({
      projects: records.map((r) => [r.id, destProject(db, mode, r.project), destProject(db, mode, r.source_project)]),
      tags: records.filter((r) => r.kind === 'source').map((r) => [r.id, normalizeTags(ruleTags(ruleOf(r.source)))]),
      released: [...new Set(edges.filter((e) => !kept.has(e.dst_id) && released.get(e.dst_id)).map((e) => e.dst_id))].sort(),
      stale: [...stale].sort(),
    }),
  );
}

/** Whether a record a package's row refers to (a reading, a cited record) was deleted or rejected here (QC410-6). */
function goneHere(db: DB): (id: string) => boolean {
  const deleted = db.prepare('SELECT 1 FROM deletions WHERE record_id = ?');
  const dead = db.prepare("SELECT 1 FROM records WHERE id = ? AND (lifecycle_state IN ('deleted', 'deletion_pending') OR review_state = 'rejected')");
  return (id) => !!deleted.get(id) || !!dead.get(id);
}

/** A record of this bank's own that a package's link may point to: here, not a demo record, not deleted. */
function liveHere(db: DB): (id: string) => boolean {
  const st = db.prepare("SELECT 1 FROM records WHERE id = ? AND is_fixture = 0 AND lifecycle_state NOT IN ('deleted', 'deletion_pending')");
  return (id) => !!st.get(id);
}

/** Everything the package holds, read, checked and cleaned (the preview, and the import before it writes). */
async function readPackage(db: DB, file: string): Promise<Read> {
  const zip = await openZipFile(file);
  try {
    const blocking: string[] = [];
    const conflicts: string[] = [];
    const reader = new Reader(zip);
    const m = (await reader.json('manifest.json')) as { format?: unknown; format_version?: unknown; schema_version?: unknown; exported_at?: unknown; originals?: unknown } | null;
    const manifest =
      m && m.format === PACKAGE_FORMAT
        ? {
            format_version: Number.isInteger(m.format_version) ? (m.format_version as number) : 0,
            schema_version: Number.isInteger(m.schema_version) ? (m.schema_version as number) : 0,
            // Only a time is shown back (QC401-3): anything else in its place is dropped.
            exported_at: typeof m.exported_at === 'string' && m.exported_at.length <= 40 && !Number.isNaN(Date.parse(m.exported_at)) ? new Date(m.exported_at).toISOString() : '',
            originals: m.originals === true,
          }
        : null;
    if (!manifest) blocking.push('This isn’t a TensorBank package (no manifest.json): export one again from TensorBank (Operations › System › Export).');
    else {
      if (manifest.format_version > PACKAGE_FORMAT_VERSION) blocking.push('It was made by a newer TensorBank: update this one first.');
      else if (manifest.format_version < PACKAGE_FORMAT_OLDEST) blocking.push('It was made by an earlier TensorBank whose packages lack some of what keeps your restrictions (removed tags, earlier readings): export it again from that bank once it is updated.');
      if (manifest.schema_version > schemaVersion(db)) blocking.push('It comes from a newer TensorBank (a later schema): update this one first.');
    }
    const own = (db.prepare('SELECT COUNT(*) AS n FROM records WHERE is_fixture = 0').get() as { n: number }).n;
    const mode = own ? 'merge' : 'empty';
    if (own) conflicts.push(`This bank already has ${own.toLocaleString('en-US')} records of its own: only what isn’t here is added, and nothing already here is changed.`);
    // Its size, from its directory, before anything is read (QC400-7).
    const dataBytes = zip.entries.filter((e) => e.name.startsWith('data/') || e.name === 'manifest.json').reduce((n, e) => n + e.size, 0);
    if (dataBytes > PACKAGE_LIMITS.dataBytes) blocking.push(`Its data is ${Math.ceil(dataBytes / 2 ** 20).toLocaleString('en-US')} MB unpacked: more than this bank imports at once (${PACKAGE_LIMITS.dataBytes / 2 ** 20} MB).`);
    const originalEntries = zip.entries.filter((e) => e.name.startsWith('originals/'));
    const originalBytes = originalEntries.reduce((n, e) => n + e.size, 0);
    if (originalBytes > PACKAGE_LIMITS.originalsBytes) blocking.push(`Its originals are ${Math.ceil(originalBytes / 2 ** 30)} GB unpacked: more than this bank imports at once.`);
    // Nothing more is read of a package that can't be imported here (a bank with records, a newer format, too large).
    if (blocking.length) return { zip, mode, plan: '', blocking, conflicts, manifest, counts: {}, data: null };

    const withheld: Record<string, number> = {};
    let redacted = 0;
    const take = <T>(c: Cleaned<T>, what: string): T | null => {
      if ('withheld' in c) {
        withheld[what] = (withheld[what] ?? 0) + 1;
        return null;
      }
      redacted += c.redacted;
      return c.row;
    };

    // Records.
    const records: PackageRecord[] = [];
    const ids = new Set<string>();
    const refs = new Set<string>();
    const present = db.prepare('SELECT 1 FROM records WHERE id = ?');
    const skip = herePlan(db);
    const presentSha = new Map<string, string>();
    let dupRefs = 0;
    let taken = 0;
    await reader.lines('data/records.jsonl', (raw, where) => {
      const r0 = checked(RecordSchema, raw, where);
      // Said by where it is, never by what it holds (QC401-3).
      if (ids.has(r0.id)) throw new PackageDamaged(`The package is damaged: ${where} repeats another record’s id.`);
      ids.add(r0.id);
      reader.charge(r0.tags.length + r0.lineage_pending.length + r0.tag_exclusions.length + r0.reading_tasks.length);
      const r = take(cleanRecord(r0), 'records');
      if (!r) return;
      // One source item is one record (records_source_item).
      const ref = r.kind === 'source' && r.source_ref ? `${r.source}\n${r.source_ref}` : null;
      if (ref && refs.has(ref)) return void dupRefs++;
      // A record this bank has (a demo record in an empty one) by the same id.
      if (present.get(r.id)) {
        // Kept as it is here; its text as the package had it, to know whether what was built on it there still holds here (QC411-6).
        presentSha.set(r.id, inputKey(r));
        return void taken++;
      }
      // Add-only: anything deleted here, a source item this bank has, a source turned off here (herePlan).
      const why = skip.why(r);
      if (why) return void skip.count[why]++;
      // As it will read here (this bank's project for it, its rule's tags with its own), checked as one (QC413-1).
      if (finalCredential(db, mode, r, skip.ruleOf)) return void (withheld.records = (withheld.records ?? 0) + 1);
      if (ref) refs.add(ref);
      records.push(r);
    });
    const kept = new Set(records.map((r) => r.id));
    if (dupRefs) conflicts.push(`${dupRefs} record(s) repeating another’s source item are left out (the first is kept).`);
    if (taken) conflicts.push(mode === 'merge' ? `${taken} record(s) this bank already has are left as they are here.` : `${taken} record(s) with the id of a demo record here are left out.`);
    if (skip.count.deleted) conflicts.push(`${skip.count.deleted} record(s) deleted here are left out: a package never brings back what you deleted.`);
    if (skip.count.collected) conflicts.push(`${skip.count.collected} record(s) of source items this bank already collected are left as they are here.`);
    if (skip.count.rules) conflicts.push(`${skip.count.rules} record(s) this bank’s source rules wouldn’t take (a source off or paused, a project it doesn’t collect, too small) are left out.`);

    // Revisions: each record's numbered 1, 2, 3… with none missing (QC400-13), as every later edit numbers on from them.
    const revisions: PackageRevision[] = [];
    const revIds = new Set<string>();
    await reader.lines('data/revisions.jsonl', (raw, where) => {
      const v = checked(RevisionSchema, raw, where);
      if (revIds.has(v.id)) throw new PackageDamaged(`The package is damaged: ${where} repeats another version’s id.`);
      revIds.add(v.id);
      if (kept.has(v.record_id)) revisions.push(take(cleanRevision(v), 'versions')!);
    });
    // A version whose id this bank already has (a deleted record's kept, scrubbed version; another record's) is never
    // renumbered into a new record: its record is left out (QC410-5).
    const revHere = db.prepare('SELECT 1 FROM revisions WHERE id = ?');
    const clashing = new Set(revisions.filter((v) => revHere.get(v.id)).map((v) => v.record_id));
    if (clashing.size) {
      for (const id of clashing) kept.delete(id);
      compact(records, (r) => kept.has(r.id));
      compact(revisions, (v) => kept.has(v.record_id));
      conflicts.push(`${clashing.size} record(s) with a version this bank already holds are left out.`);
    }
    // Each record's versions in one list (appended to, never copied: QC401-7).
    const byRecord = new Map<string, PackageRevision[]>();
    for (const v of revisions) {
      const list = byRecord.get(v.record_id);
      if (list) list.push(v);
      else byRecord.set(v.record_id, [v]);
    }
    // What each record shows is its latest applied version (QC401-10: a source update is compared with them). A record
    // whose versions don't end at what it shows (none applied, or a package made otherwise) gets one more that does.
    const showing = new Map<string, number>();
    for (const r of records) {
      const list = byRecord.get(r.id) ?? [];
      list.sort((a, b) => a.seq - b.seq);
      if (list.some((v, i) => v.seq !== i + 1)) throw new PackageDamaged(`The package is damaged: the versions of ${r.id} aren’t numbered 1, 2, 3… without a gap.`);
      const latest = list.filter((v) => v.applied === 1).at(-1);
      if (!latest || latest.title !== r.title || latest.body_md !== r.body_md) showing.set(r.id, list.length + 1);
    }
    const repaired = [...showing.keys()].filter((id) => byRecord.has(id)).length;
    if (repaired) conflicts.push(`${repaired} record(s) whose versions don’t end at what they show get a version for it.`);

    // Links: checked as stored (QC400-12). One to a record not here is left out, and what rested on it is held.
    const edges: PackageEdge[] = [];
    const blockedByMissing = new Set<string>();
    const edgeKeys = new Set<string>();
    let missingEnds = 0;
    // A link to a record this bank has (merging: the same record, by its id) is kept; one leaving a record already here
    // is not (nothing here changes).
    const here = liveHere(db);
    await reader.lines('data/edges.jsonl', (raw, where) => {
      const e = take(cleanEdge(checked(EdgeSchema, raw, where)), 'links');
      if (!e || !kept.has(e.src_id)) return;
      if (!kept.has(e.dst_id) && !here(e.dst_id)) {
        missingEnds++;
        if (e.rel === 'derived_from' || e.rel === 'cites') blockedByMissing.add(e.src_id);
        return;
      }
      const key = `${e.src_id}\n${e.dst_id}\n${e.rel}`;
      if (edgeKeys.has(key)) return;
      edgeKeys.add(key);
      edges.push(e);
    });
    if (missingEnds) conflicts.push(`${missingEnds} link(s) to records not in it are left out; ${blockedByMissing.size} record(s) built on one are held from apps and bots, as they were where it was removed.`);

    // Commitments and decisions: matched across readings by their own identity (QC400-9), with the reading they came from.
    const commitments: PackageCommitment[] = [];
    const cmtIds = new Set<string>();
    const cmtHere = db.prepare('SELECT 1 FROM commitments WHERE id = ?');
    // The reading a row came from: one in the package, or one here that is still live (kept as it is); one deleted or
    // rejected here takes the row with it (it was shown nowhere because of that: QC410-6); otherwise none.
    const gone = goneHere(db);
    // (Deleted or rejected here first: a rejected reading is still a record here, but its rows stay out: QC411-10.)
    const reading = (id: string | null): string | null | false => (!id ? null : kept.has(id) ? id : gone(id) ? false : here(id) ? id : null);
    let goneReadings = 0;
    await reader.lines('data/commitments.jsonl', (raw, where) => {
      const c0 = checked(CommitmentSchema, raw, where);
      if (cmtIds.has(c0.id)) throw new PackageDamaged(`The package is damaged: ${where} repeats another commitment’s id.`);
      cmtIds.add(c0.id);
      reader.charge(c0.cites.length);
      const c = take(cleanCommitment(c0), 'commitments and decisions');
      if (!c || !kept.has(c.source_record_id) || cmtHere.get(c.id)) return;
      const from = reading(c.result_record_id);
      if (from === false) return void goneReadings++;
      commitments.push({
        ...c,
        result_record_id: from,
        fingerprint: c.fingerprint ?? commitmentIdentity(c.source_record_id, c.kind, c.text),
        // What its words name bounds who may read it too, whatever the package says it cites (QC401-4: commitments.ts).
        cites: [...new Set([...c.cites, ...recordIdsIn([c.text, c.who ?? '', c.why ?? '', c.quote].join('\n'))])],
      });
    });

    // People: each with its mentions in kept records, checked together (cleanPerson: QC401-1).
    const entityRows = new Map<string, PackageEntity>();
    await reader.lines('data/people/entities.jsonl', (raw, where) => {
      const e0 = checked(EntitySchema, raw, where);
      if (entityRows.has(e0.id)) throw new PackageDamaged(`The package is damaged: ${where} repeats another person’s id.`);
      reader.charge(e0.aliases.length + e0.note_names.length + e0.note_cites.length);
      entityRows.set(e0.id, e0);
    });
    const mentionsOf = new Map<string, PackageMention[]>();
    const mentionKeys = new Set<string>();
    await reader.lines('data/people/mentions.jsonl', (raw, where) => {
      const m0 = checked(MentionSchema, raw, where);
      reader.charge(m0.names.length);
      if (!entityRows.has(m0.entity_id) || !kept.has(m0.record_id)) return;
      const key = `${m0.entity_id}\n${m0.record_id}`;
      if (mentionKeys.has(key)) return;
      mentionKeys.add(key);
      const from = reading(m0.result_record_id);
      if (from === false) return void goneReadings++;
      const m = { ...m0, result_record_id: from };
      const list = mentionsOf.get(m.entity_id);
      if (list) list.push(m);
      else mentionsOf.set(m.entity_id, [m]);
    });
    const entities: PackageEntity[] = [];
    const mentions: PackageMention[] = [];
    let mentionsLeft = 0;
    let matched = 0;
    const mentioned = new Set<string>();
    const mentionText = (m: PackageMention) => [m.name, m.role, m.organization, m.quote, ...m.names.flatMap((n) => [n.name, n.quote])].filter((x): x is string => !!x);
    // What a matched entry here shows with the new mentions (its fields and the mentions it keeps), and the new ones so far.
    const incoming = new Map<string, string[]>();
    const joins: Join[] = [];
    let orphans = 0;
    for (const e0 of entityRows.values()) {
      const p = take(cleanPerson(e0, mentionsOf.get(e0.id) ?? []), 'people');
      if (!p) continue;
      const target = matchHere(db, p.entity);
      if (target) {
        // Shown together with the entry here (people.ts peopleCredential's rule, QC410-1): a credential formed across
        // them leaves these mentions out.
        const add = p.mentions.flatMap(mentionText);
        const before = incoming.get(target) ?? [];
        if (crossCredential([...before, ...add]) || formsCredential(db, target, add)) {
          withheld.mentions = (withheld.mentions ?? 0) + p.mentions.length;
          continue;
        }
        incoming.set(target, [...before, ...add]);
        // Which entry it joined, and why: matched again in the transaction (QC411-7).
        joins.push({ entity: { id: p.entity.id, kind: p.entity.kind, name: p.entity.name, aliases: p.entity.aliases }, target });
        matched++;
      } else {
        // A name with nothing behind it here is left out (its mentions all left: a record deleted here, say: QC410-8),
        // unless the owner wrote it and what its note names is here (in the package or this bank).
        const noteOk = p.entity.owner_set === 1 && p.entity.note_cites.every((id) => kept.has(id) || here(id));
        if (!p.mentions.length && !noteOk) {
          orphans++;
          continue;
        }
        // Everything it would show together (its fields and every mention kept), checked as one (QC411-1).
        if (crossCredential([p.entity.name, p.entity.note ?? '', ...p.entity.aliases, ...p.mentions.flatMap(mentionText)])) {
          withheld.people = (withheld.people ?? 0) + 1;
          continue;
        }
        // Its names as the mentions kept spell them, by people.ts forgetRecordMentions' rules (QC411-2, QC412-1): the names
        // they saved, and for one from before names were kept, each of its names its quote spells. A spelling known only
        // from a record left out stays out; an entry no kept mention names is left out whole. The owner's own entry keeps
        // the names they gave it.
        const ownEntry = p.entity.owner_set === 1;
        const used: string[] = [];
        for (const m of p.mentions) {
          for (const n of [m.name, ...m.names.map((x) => x.name)]) if (n && !used.includes(n)) used.push(n);
          if (!m.name) for (const a of [p.entity.name, ...p.entity.aliases]) {
            const s = spelledIn(m.quote, nameKey(a));
            if (s && !used.includes(s)) used.push(s);
          }
        }
        const keys = new Set(used.map(nameKey));
        if (!ownEntry && !keys.size) {
          orphans++;
          continue;
        }
        const spelled = (n: string) => (used.includes(n) ? n : used.find((u) => nameKey(u) === nameKey(n)));
        const name = ownEntry ? p.entity.name : (spelled(p.entity.name) ?? used[0]!);
        const aliases = ownEntry ? p.entity.aliases : [...new Set(p.entity.aliases.filter((a) => keys.has(nameKey(a))).map((a) => spelled(a)!))].filter((a) => a !== name);
        // What its note names bounds who may read it, whatever the package says it cites (QC401-4: people.ts).
        entities.push({ ...p.entity, name, aliases, note_cites: [...new Set([...p.entity.note_cites, ...recordIdsIn(`${name}\n${p.entity.note ?? ''}`)])] });
      }
      // One by one: an entity can have more mentions than a call takes arguments (QC403-4). Each record names an entity
      // once (two of the package's matched to one here).
      for (const m of p.mentions) {
        const to = target ?? m.entity_id;
        if (mentioned.has(`${to}\n${m.record_id}`)) continue;
        mentioned.add(`${to}\n${m.record_id}`);
        mentions.push({ ...m, entity_id: to });
      }
      mentionsLeft += p.dropped;
    }
    if (mentionsLeft) withheld.mentions = (withheld.mentions ?? 0) + mentionsLeft;
    if (matched) conflicts.push(`${matched} person(s) or organization(s) this bank already knows keep their entry here; the new records’ mentions are added to them.`);
    if (orphans) conflicts.push(`${orphans} person(s) or organization(s) named only in records left out are left out too.`);
    if (goneReadings) conflicts.push(`${goneReadings} commitment(s), decision(s) or mention(s) from a reading deleted or rejected here are left out.`);

    const reviews: { record_id: string; state: string; at: string }[] = [];
    await reader.lines('data/review_events.jsonl', (raw, where) => {
      const e = checked(ReviewEventSchema, raw, where);
      if (kept.has(e.record_id)) reviews.push(e);
    });

    const p = (await reader.json('data/projects.json')) as { aliases?: unknown } | null;
    const folded = new Set<string>();
    const projects = reader
      .rowsOf(Array.isArray(p?.aliases) ? p.aliases : [])
      .map((a, i) => take(cleanProjectAlias(checked(ProjectAliasSchema, a, `data/projects.json alias ${i + 1}`)), 'project aliases'))
      .filter((a): a is NonNullable<typeof a> => a !== null && !folded.has(foldCase(a.alias)) && !!folded.add(foldCase(a.alias)))
      // Not into a bank in use: a new alias would reroute this bank's own projects past their restrictions (QC410-4).
      .filter(() => mode === 'empty');
    if (mode === 'merge' && folded.size) conflicts.push('Project aliases are not brought into a bank in use (they could move this bank’s own records between projects): set them in Projects.');

    const j = await reader.json('data/jobs.json');
    const cleanJobs = reader
      .rowsOf(Array.isArray(j) ? j : [])
      .map((x, i) => take(cleanJob(checked(JobSchema, x, `data/jobs.json job ${i + 1}`)), 'repeatable jobs'))
      .filter((x): x is PackageJob => x !== null);
    if (cleanJobs.some((x) => x.versions.some((v) => Array.isArray(v.definition.connections) && v.definition.connections.length))) {
      conflicts.push('Repeatable jobs come without the connections they needed (none are here yet): give them again in Operations › Jobs.');
    }
    // Each as this bank would take it (jobs.ts planJobImport, the same the import writes by: CQ401-1).
    const jobs: JobImport[] = [];
    let jobsRefused = 0;
    let jobsHere = 0;
    // Add-only: a job by a name this bank has already is left as it is here.
    const jobHere = db.prepare('SELECT name FROM jobs');
    const jobNames = new Set((jobHere.all() as { name: string }[]).map((x) => foldCase(x.name.trim())));
    for (const x of cleanJobs) {
      if (jobNames.has(foldCase(x.name.trim()))) {
        jobsHere++;
        continue;
      }
      try {
        jobs.push(planJobImport(db, { name: x.name, kind: x.kind, versions: [...x.versions].sort((a, b) => a.version - b.version).map((v) => ({ definition: v.definition, created_at: v.created_at ?? undefined })) }));
      } catch (err) {
        if (!(err instanceof RecordError)) throw err;
        jobsRefused++;
      }
    }
    if (jobsHere) conflicts.push(`${jobsHere} repeatable job(s) with the name of one here are left as they are here.`);
    if (jobsRefused) conflicts.push(`${jobsRefused} repeatable job(s) this bank would refuse (a version it can’t take) are left out.`);
    const room = JOB_LIMITS.jobsMax - (db.prepare('SELECT COUNT(*) AS n FROM jobs').get() as { n: number }).n;
    if (jobs.length > room) conflicts.push(`Only ${Math.max(room, 0)} more repeatable job(s) fit here: the rest are left out.`);

    // Originals: each as listed with its type (QC400-16) and its name cleaned (QC401-2); checked for credentials as they
    // are imported (QC400-5).
    // null: listed with a type a package doesn't carry (never taken from its extension instead).
    const listed = new Map<string, { mime: string; filename: string | null; created_at: string } | null>();
    await reader.lines('data/originals.jsonl', (raw, where) => {
      const o0 = checked(OriginalSchema, raw, where);
      const o = take(cleanOriginalMeta(o0), 'originals');
      listed.set(o0.sha256, o ? { mime: o.mime, filename: o.filename, created_at: o.created_at } : null);
    });
    const originals: NonNullable<Read['data']>['originals'] = [];
    // Only the originals of records and versions coming in: one belonging only to a record left out (deleted here, say)
    // is never stored (QC410-2).
    const wanted = new Set([...records.map((r) => r.original_sha256), ...revisions.map((v) => v.original_sha256)].filter((s): s is string => !!s));
    for (const entry of originalEntries) {
      if (!wanted.has(/^originals\/([0-9a-f]{64})\./.exec(entry.name)?.[1] ?? '')) continue;
      const m2 = /^originals\/([0-9a-f]{64})\.([a-z0-9]+)$/.exec(entry.name);
      if (m2 && listed.has(m2[1]!) && !listed.get(m2[1]!)) continue; // counted as its listing was read
      const mime = m2 ? (listed.has(m2[1]!) ? listed.get(m2[1]!)?.mime : EXT_MIME[m2[2]!]) : undefined;
      if (!m2 || !mime || entry.size > PACKAGE_LIMITS.originalBytes) {
        withheld.originals = (withheld.originals ?? 0) + 1;
        continue;
      }
      const meta = listed.get(m2[1]!);
      originals.push({ entry, sha256: m2[1]!, mime, filename: meta?.filename ?? null, created_at: meta?.created_at ?? nowIso() });
    }

    const left = Object.entries(withheld);
    if (left.length) conflicts.push(`Left out, as they hold what today’s rules take for a credential (or can’t be checked): ${left.map(([k, n]) => `${n} ${k}`).join(', ')}.`);
    if (redacted) conflicts.push(`${redacted.toLocaleString('en-US')} value(s) that today’s rules take for a credential are redacted as they are imported.`);
    if (originals.length) conflicts.push('Each original is checked for credentials as it is imported: one that can’t be shown clean is left out, its record kept.');
    const counts = {
      records: records.length,
      revisions: revisions.length,
      links: edges.length,
      commitments_and_decisions: commitments.length,
      people: entities.length,
      review_events: reviews.length,
      project_aliases: projects.length,
      repeatable_jobs: jobs.length,
      originals: originals.length,
    };
    // What the owner is shown and approves, as one fingerprint: the import is refused if planning again gives another
    // (QC410-10).
    const stale = staleOnArrival(db, mode, records, edges, kept, presentSha);
    if (stale.size) conflicts.push(`${stale.size} summary or other AI result(s) built on a record whose text here differs from the package’s come in stale (to be written again).`);
    const decisions = decisionsOf(db, mode, records, edges, kept, stale);
    const plan = sha256hex(
      JSON.stringify({
        mode,
        records: [...kept].sort(),
        entities: entities.map((e) => `${e.id}\n${e.name}\n${e.aliases.join('\n')}`).sort(),
        mentions: mentions.map((m) => `${m.entity_id}\n${m.record_id}`).sort(),
        joins: joins.map((j) => `${j.entity.id}\n${j.target}`).sort(),
        commitments: commitments.map((c) => `${c.id}\n${c.result_record_id ?? ''}`).sort(),
        edges: edges.map((e) => `${e.src_id}\n${e.dst_id}\n${e.rel}`).sort(),
        jobs: jobs.map((x) => x.name).sort(),
        originals: originals.map((o) => o.sha256).sort(),
        decisions,
        conflicts,
      }),
    );
    return {
      zip,
      mode,
      plan,
      blocking,
      conflicts,
      manifest,
      counts,
      data: { records, blockedByMissing, revisions, showing, jobsRefused, edges, commitments, entities, mentions, reviews, projects, jobs, originals, joins, presentSha, stale, decisions },
    };
  } catch (err) {
    await zip.close();
    throw err;
  }
}

/** What a package holds and whether it can be imported here, read without changing anything. */
export async function previewPackage(db: DB, file: string): Promise<PackagePreview> {
  let p: Read;
  try {
    p = await readPackage(db, file);
  } catch (err) {
    // Damaged: said, as what blocks it.
    if (!(err instanceof PackageDamaged)) throw err;
    return { ok: false, mode: 'empty', plan: '', manifest: null, counts: {}, blocking: [err.message], conflicts: [], not_included: NOT_INCLUDED, restore_note: RESTORE_NOTE };
  }
  await p.zip.close();
  return { ok: !p.blocking.length, mode: p.mode, plan: p.plan, manifest: p.manifest, counts: p.counts, blocking: p.blocking, conflicts: p.conflicts, not_included: NOT_INCLUDED, restore_note: RESTORE_NOTE };
}

/**
 * Imports a package into this bank (empty, or add-only), as its preview said. Refused if anything blocks it now (the bank
 * changed under the preview). Originals are checked and their files written first; then everything, their rows included, in one
 * transaction (QC400-17), the files removed again if it fails. Private context is worked out again from the records,
 * and every record indexed. Returns what was imported.
 */
export async function importPackage(db: DB, config: Pick<Config, 'artifactsDir'>, file: string, opts: { plan?: string | undefined } = {}): Promise<Record<string, number>> {
  const p = await readPackage(db, file);
  const staged: StagedArtifact[] = [];
  try {
    if (p.blocking.length || !p.data) throw new RecordError(p.blocking[0] ?? 'This package can’t be imported here.', 'conflict');
    // As the owner saw it: planned again now, the same records, people, links, jobs and notes (QC410-10).
    if (opts.plan !== undefined && opts.plan !== p.plan) throw new RecordError('This bank changed since the preview, so the package would now import differently: upload it again to see what it would do.', 'conflict');
    const d = p.data;
    let originalsLeft = 0;
    for (const o of d.originals) {
      const bytes = await p.zip.read(o.entry, PACKAGE_LIMITS.originalBytes);
      // The bytes its name promises, of a type today's rules can read and find nothing in (QC400-5).
      if (sha256hex(bytes) !== o.sha256 || squareOriginalRefused(bytes, o.mime) || originalWithheld(bytes, o.mime)) { // TensorSquare fork (docs/fork-ledger.md)
        originalsLeft++;
        continue;
      }
      staged.push(stageArtifact(config.artifactsDir, bytes, { mime: o.mime, filename: o.filename, created_at: o.created_at }));
    }
    const stored = new Set(staged.map((s) => s.row.sha256));
    const counts = { ...p.counts, originals: staged.length, repeatable_jobs: 0, originals_left_out: originalsLeft, repeatable_jobs_left_out: d.jobsRefused };
    db.transaction(() => {
      // As the preview said, as it is written: a record that has since arrived here by its id or source item, or been
      // deleted, or whose source was turned off, means the bank changed under the preview (add-only never overwrites).
      const skip = herePlan(db);
      const present = db.prepare('SELECT 1 FROM records WHERE id = ?');
      if (d.records.some((r) => present.get(r.id) || skip.why(r))) throw new RecordError('This bank changed since the preview (a record in the package arrived or was deleted here meanwhile): upload the package again.', 'conflict');
      // And each link's far end is still here (or in the package).
      const here = liveHere(db);
      const keptIds = new Set(d.records.map((r) => r.id));
      if (d.edges.some((e) => !keptIds.has(e.dst_id) && !here(e.dst_id))) throw new RecordError('A record the package links to was deleted here meanwhile: upload the package again.', 'conflict');
      // Everything else decided before the archive was read through, decided the same now (QC410-11): no version id has
      // arrived here; no new person has turned up here by id or name; each entry the mentions join is still here, and
      // shown with them holds no credential; no job of the same name has been made.
      const revHere = db.prepare('SELECT 1 FROM revisions WHERE id = ?');
      const newEntities = new Set(d.entities.map((e) => e.id));
      const entityHere = db.prepare('SELECT 1 FROM entities WHERE id = ?');
      const joined = new Map<string, string[]>();
      for (const m of d.mentions) if (!newEntities.has(m.entity_id)) joined.set(m.entity_id, [...(joined.get(m.entity_id) ?? []), ...[m.name, m.role, m.organization, m.quote, ...m.names.flatMap((n) => [n.name, n.quote])].filter((x): x is string => !!x)]);
      const jobNames = new Set((db.prepare('SELECT name FROM jobs').all() as { name: string }[]).map((x) => foldCase(x.name.trim())));
      // A bank planned as empty is still empty (QC411-3); each joined entry is still the one its names match (QC411-7);
      // no reading a row keeps has been deleted or rejected here (QC411-10); this bank's decisions for what comes in
      // (projects, rule tags, released holds, staleness) are as planned (QC411-5).
      const gone = goneHere(db);
      const keptReading = (id: string | null) => !id || keptIds.has(id) || !gone(id);
      const stale = staleOnArrival(db, p.mode, d.records, d.edges, keptIds, d.presentSha);
      if (
        (p.mode === 'empty' && (db.prepare('SELECT COUNT(*) AS n FROM records WHERE is_fixture = 0').get() as { n: number }).n > 0) ||
        d.revisions.some((v) => revHere.get(v.id)) ||
        d.records.some((r) => finalCredential(db, p.mode, r, skip.ruleOf)) ||
        d.entities.some((e) => matchHere(db, e)) ||
        d.joins.some((j) => matchHere(db, j.entity) !== j.target) ||
        [...joined.keys()].some((id) => !entityHere.get(id)) ||
        [...joined].some(([id, add]) => crossCredential(add) || formsCredential(db, id, add)) ||
        d.jobs.some((x) => jobNames.has(foldCase(x.name.trim()))) ||
        d.commitments.some((c) => !keptReading(c.result_record_id)) ||
        d.mentions.some((m) => !keptReading(m.result_record_id)) ||
        decisionsOf(db, p.mode, d.records, d.edges, keptIds, stale) !== d.decisions
      ) {
        throw new RecordError('This bank changed since the preview (a record, person, version, job or rule the package depends on changed here meanwhile): upload the package again.', 'conflict');
      }
      commitStaged(db, config.artifactsDir, staged);
      const now = nowIso();
      const orig = (s: string | null) => (s && stored.has(s) ? s : null);
      const rec = db.prepare(
        `INSERT INTO records (id, kind, type, title, project, source, source_ref, original_sha256, body_md, body_sha256, origin_kind, origin_principal_id, review_state,
           lifecycle_state, owner_override, stale, pinned, importance, is_fixture, source_created_at, source_modified_at, observed_at, verified_at, created_at, updated_at,
           lineage_blocked, source_project, source_project_known, project_owner_set, cites_changed, decay_class, valid_until, source_seen_modified_at, source_began_at)
         VALUES (@id, @kind, @type, @title, @project, @source, @source_ref, @original_sha256, @body_md, @body_sha256, @origin_kind, NULL, @review_state,
           @lifecycle_state, @owner_override, @stale, @pinned, @importance, 0, @source_created_at, @source_modified_at, @observed_at, @verified_at, @created_at, @updated_at,
           @lineage_blocked, @source_project, @source_project_known, @project_owner_set, @cites_changed, @decay_class, @valid_until, @source_seen_modified_at, @source_began_at)`,
      );
      const tag = db.prepare('INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (record_id, tag) DO NOTHING');
      // What held it from bots there (a brief waiting, a lesson for one bot) holds it from every bot here: owner-only, by
      // rule (records.ts markOwnerOnly), until the owner says otherwise (QC400-6).
      const ownerOnly = db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, 'rule', ?) ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule' WHERE record_tags.origin = 'source'");
      const pending = db.prepare('INSERT INTO lineage_pending (record_id, reason, sha256, since) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING');
      // A tag the owner removed stays removed (QC401-5); which task wrote it stays known (QC401-11).
      const excluded = db.prepare('INSERT INTO record_tag_exclusions (record_id, tag, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
      const wrote = db.prepare('INSERT INTO reading_provenance (record_id, task) VALUES (?, ?) ON CONFLICT DO NOTHING');
      // This bank's own rules for what arrives from a source (QC410-3): its tags and privacy (owner-only, sensitive) by
      // rule, as insertRecord gives a new source record, on top of what the package keeps; and its project names.
      const ruleTag = db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, 'rule', ?) ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule'");
      for (const r of d.records) {
        const { tags, lineage_pending: holds, held_from_bots: held, written_by: _w, tag_exclusions: exclusions, reading_tasks: tasks, ...row } = r;
        rec.run({
          ...row,
          project: destProject(db, p.mode, r.project),
          // What its source last said, named as this bank names it too: else the next observation would read the mapped
          // project as the owner's move and stop following the source (records.ts applySourceProject, QC415-2).
          source_project: destProject(db, p.mode, r.source_project),
          original_sha256: orig(r.original_sha256),
          body_sha256: sha256hex(r.body_md),
          lineage_blocked: r.lineage_blocked === 1 || d.blockedByMissing.has(r.id) ? 1 : 0,
          // Built on a record here whose text differs from what it was written from: stale (QC411-6).
          stale: r.stale === 1 || stale.has(r.id) ? 1 : 0,
        });
        for (const t of tags) tag.run(r.id, t.tag, t.origin, now);
        if (r.kind === 'source') for (const t of normalizeTags(ruleTags(skip.ruleOf(r.source)))) ruleTag.run(r.id, t, now);
        if (held) ownerOnly.run(r.id, OWNER_ONLY_TAG, now);
        for (const h of holds) pending.run(r.id, h.reason, h.sha256, h.since);
        for (const t of exclusions) excluded.run(r.id, t, now);
        for (const t of tasks) wrote.run(r.id, t);
      }
      const rev = db.prepare(
        `INSERT INTO revisions (id, record_id, seq, title, body_md, body_sha256, original_sha256, origin_kind, actor, note, applied, source_modified_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'package', ?, ?, ?, ?)`,
      );
      // (A version id this bank already has left its record out of the plan, and was checked again above: QC410-5.)
      for (const v of d.revisions) rev.run(v.id, v.record_id, v.seq, v.title, v.body_md, sha256hex(v.body_md), orig(v.original_sha256), v.origin_kind, v.note, v.applied, v.source_modified_at, v.created_at);
      // A record whose versions don't end at what it shows (or that came without any) gets one that does (QC401-10): the
      // owner's, if they had edited it, so a source update is held behind it as it was.
      for (const r of d.records) {
        const seq = d.showing.get(r.id);
        if (seq === undefined) continue;
        rev.run(newId('rev'), r.id, seq, r.title, r.body_md, sha256hex(r.body_md), orig(r.original_sha256), r.owner_override === 1 ? 'owner' : r.origin_kind, 'What it showed when it was exported.', 1, r.source_modified_at, r.updated_at);
      }
      // Each record's count (its versions run 1…n) and current version (its latest applied).
      db.prepare(
        `UPDATE records SET revision_count = (SELECT COUNT(*) FROM revisions v WHERE v.record_id = records.id),
           current_revision_id = (SELECT v.id FROM revisions v WHERE v.record_id = records.id AND v.applied = 1 ORDER BY v.seq DESC LIMIT 1)
         WHERE id IN (SELECT value FROM json_each(?))`,
      ).run(JSON.stringify(d.records.map((r) => r.id)));
      // Plain inserts (no OR IGNORE: QC400-12): every row is checked and its duplicates dropped above, so one the schema
      // still refuses fails the import whole rather than vanishing.
      const edge = db.prepare('INSERT INTO edges (id, src_id, dst_id, rel, created_at, origin, confidence, evidence, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
      for (const e of d.edges) edge.run(newId('edg'), e.src_id, e.dst_id, e.rel, e.created_at, e.origin, e.confidence, e.evidence, e.resolved_at);
      const cmt = db.prepare(
        `INSERT INTO commitments (id, kind, text, who, due_date, why, quote, source_record_id, result_record_id, project, status, owner_set, fingerprint, created_at, updated_at,
           done_at, cites, extracted_who, extracted_due, extracted_known, private, held)
         VALUES (@id, @kind, @text, @who, @due_date, @why, @quote, @source_record_id, @result_record_id, @project, @status, @owner_set, @fingerprint, @created_at, @updated_at,
           @done_at, @cites, @extracted_who, @extracted_due, @extracted_known, @private, @held)`,
      );
      // What a commitment or note cites bounds who may read it, whether those records are here or not (people.ts).
      for (const c of d.commitments) cmt.run({ ...c, cites: JSON.stringify(c.cites) });
      const ent = db.prepare(
        `INSERT INTO entities (id, kind, name, note, owner_set, created_at, updated_at, note_cites, note_names, note_private, note_held)
         VALUES (@id, @kind, @name, @note, @owner_set, @created_at, @updated_at, @note_cites, @note_names, @note_private, @note_held)`,
      );
      const ali = db.prepare('INSERT INTO entity_aliases (kind, alias_key, alias, entity_id) VALUES (?, ?, ?, ?) ON CONFLICT (kind, alias_key) DO NOTHING');
      for (const e of d.entities) {
        const { aliases, ...row } = e;
        ent.run({ ...row, note_cites: JSON.stringify(row.note_cites), note_names: JSON.stringify(row.note_names) });
        // An entity's other names (one another entity has already keeps it: merge them here instead).
        for (const a of [e.name, ...aliases]) if (nameKey(a)) ali.run(e.kind, nameKey(a), a, e.id);
      }
      const men = db.prepare(
        'INSERT INTO entity_mentions (entity_id, record_id, result_record_id, role, organization, quote, created_at, name) VALUES (@entity_id, @record_id, @result_record_id, @role, @organization, @quote, @created_at, @name)',
      );
      const said = db.prepare('INSERT INTO entity_mention_names (entity_id, record_id, name, quote) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING');
      for (const { names, ...m } of d.mentions) {
        men.run(m);
        // Every name the record used for it (QC401-12).
        for (const n of names) said.run(m.entity_id, m.record_id, n.name, n.quote);
      }
      const rv = db.prepare('INSERT INTO review_events (record_id, state, at) VALUES (?, ?, ?)');
      for (const e of d.reviews) rv.run(e.record_id, e.state, e.at);
      // An alias this bank has already (one a new install starts with) is kept as it is.
      const pa = db.prepare('INSERT INTO project_aliases (alias_folded, alias, canonical, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (alias_folded) DO NOTHING');
      for (const a of d.projects) pa.run(foldCase(a.alias), a.alias, a.canonical, a.created_at);
      // Repeatable jobs, each whole or not at all (jobs.ts importJob: QC400-14/15).
      for (const j of d.jobs) {
        try {
          importJob(db, j);
          counts.repeatable_jobs++;
        } catch (err) {
          if (!(err instanceof RecordError)) throw err;
          counts.repeatable_jobs_left_out++;
        }
      }
      // What each record rests on, worked out from what it says as well as from the links the package lists (QC401-4), as
      // this bank does as text arrives: the records its text, its versions and its original name are its dependencies
      // (add only), and one not here holds it (lineage-incomplete) until it is.
      // Which records each stored original belongs to (a record and its versions often share one): each original read
      // once, whatever its number of versions (QC402-4).
      const readersOf = new Map<string, Set<string>>();
      const belongs = (id: string, sha: string | null) => {
        if (!sha) return;
        const set = readersOf.get(sha);
        if (set) set.add(id);
        else readersOf.set(sha, new Set([id]));
      };
      for (const r of d.records) {
        syncCitations(db, r.id, r.title, r.body_md);
        belongs(r.id, orig(r.original_sha256));
      }
      for (const v of d.revisions) {
        citeIds(db, v.record_id, recordIdsIn(`${v.title}\n${v.body_md}`));
        belongs(v.record_id, orig(v.original_sha256));
      }
      const originalOf = db.prepare('SELECT * FROM artifacts WHERE sha256 = ?');
      for (const [sha, ids] of readersOf) {
        const a = originalOf.get(sha) as Parameters<typeof readArtifact>[1] | undefined;
        if (!a) continue;
        const text = readArtifact(config.artifactsDir, a).toString('utf8');
        for (const id of ids) citeFromOriginalText(db, id, sha, text);
      }
      // Built on a record of this bank's that was released from a hold (its unverified versions became readable,
      // lineage_releases): a record from elsewhere may quote one of those versions, so it is held as one written here
      // before the release would be (records.ts holdDescendants), whatever its own dates say (QC410-7); a commitment
      // or a person's note naming one, too.
      const released = db.prepare('SELECT 1 FROM lineage_releases WHERE record_id = ? LIMIT 1');
      const isReleased = (id: string) => !keptIds.has(id) && !!released.get(id);
      const restsOn = db.prepare("SELECT DISTINCT dst_id FROM edges WHERE src_id = ? AND rel IN ('cites', 'derived_from')");
      for (const r of d.records) for (const { dst_id } of restsOn.all(r.id) as { dst_id: string }[]) if (isReleased(dst_id)) markLineageIncomplete(db, r.id, 'legacy', dst_id);
      const holdCmt = db.prepare('UPDATE commitments SET held = 1 WHERE id = ?');
      for (const c of d.commitments) if (c.cites.some(isReleased)) holdCmt.run(c.id);
      const holdNote = db.prepare('UPDATE entities SET note_held = 1 WHERE id = ?');
      for (const e of d.entities) if (e.note_cites.some(isReleased)) holdNote.run(e.id);
      // What is private context, worked out from what came in only (owner-only and private flags): nothing already here
      // is touched, a tag the owner removed from one of their records included (QC410-9).
      rescanPrivateContext(db, { records: d.records.map((r) => r.id), entities: d.entities.map((e) => e.id), commitments: d.commitments.map((c) => c.id) });
      for (const r of d.records) indexRecord(db, r.id);
    })();
    return counts;
  } catch (err) {
    discardStaged(db, config.artifactsDir, staged);
    throw err;
  } finally {
    await p.zip.close();
  }
}

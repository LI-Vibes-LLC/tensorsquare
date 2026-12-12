import { PRIOR_READINGS_LIVE } from './commitments.js';
import type { Writable } from 'node:stream';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { readArtifact, type ArtifactRow } from './artifacts.js';
import type { Config } from './config.js';
import { closeSnapshot, openSnapshot, schemaVersion, type DB } from './db/db.js';
import { getTags } from './records.js';
import { exportJob } from './jobs.js';
import {
  cleanCommitment,
  cleanEdge,
  cleanPerson,
  cleanJob,
  cleanProjectAlias,
  cleanRecord,
  cleanRevision,
  originalMime,
  originalWithheld,
  ORIGINAL_EXT,
  PACKAGE_COLUMNS,
  PACKAGE_FORMAT,
  PACKAGE_FORMAT_VERSION,
  type Cleaned,
  type PackageCommitment,
  type PackageEdge,
  type PackageEntity,
  type PackageJob,
  type PackageMention,
  type PackageRecord,
  type PackageRevision,
} from './package-format.js';
import { redactJsonValue, redactSecrets } from './secrets.js';

// The owner's whole bank as a zip, so nothing is locked in: every record as a Markdown file with its
// metadata in front matter (folders by project), the same as JSON lines with tags, revisions, links,
// projects and connections (names only: no credential of any kind is ever exported), and, if asked,
// the originals. Records being deleted are left out. Written as it is read (records in pages), so a
// large bank is never held in memory.

// What each file carries, and how it is cleaned on the way out, is the package's contract (package-format.ts).

const ZIP64 = 0xffffffff;
const deflateRaw = promisify(zlib.deflateRaw);

/** A zip archive written to a stream, entry by entry (each entry is compressed in memory first). */
export class ZipWriter {
  private offset = 0;
  private readonly central: Buffer[] = [];
  private count = 0;

  constructor(private readonly out: Writable) {}

  private async write(b: Buffer): Promise<void> {
    // A destination already gone (a download cancelled) ends the export: its caller closes what it holds (QC340-1).
    if (this.out.destroyed || this.out.writableEnded) throw new Error('The export destination closed before the export finished.');
    this.offset += b.length;
    if (!this.out.write(b)) await new Promise<void>((resolve, reject) => {
      // Drained, failed, or closed without either (a cancelled download while it waited): settled each way, so the
      // export never waits forever with its snapshot open.
      const done = (err?: Error) => {
        this.out.off('drain', ok);
        this.out.off('error', done);
        this.out.off('close', closed);
        if (err) reject(err);
        else resolve();
      };
      const ok = () => done();
      const closed = () => done(new Error('The export destination closed before the export finished.'));
      this.out.once('drain', ok);
      this.out.once('error', done);
      this.out.once('close', closed);
    });
  }

  async add(name: string, data: Buffer | string, modified = new Date()): Promise<void> {
    const raw = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    // Compressed on libuv's thread pool, not the serving thread: an original can be 64 MiB (CQ343-2).
    const deflated = await deflateRaw(raw);
    const stored = deflated.length >= raw.length; // already compressed (an image, a PDF): kept as it is
    const body = stored ? raw : deflated;
    const crc = zlib.crc32(raw);
    const fileName = Buffer.from(name, 'utf8');
    const { time, date } = dosTime(modified);
    const offset = this.offset;
    const big = raw.length >= ZIP64 || body.length >= ZIP64;
    // Local header: sizes up front (known), zip64 extra when an entry is over 4 GB.
    const localExtra = big ? zip64Extra([raw.length, body.length]) : Buffer.alloc(0);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(big ? 45 : 20, 4);
    local.writeUInt16LE(0x0800, 6); // names are UTF-8
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(big ? ZIP64 : body.length, 18);
    local.writeUInt32LE(big ? ZIP64 : raw.length, 22);
    local.writeUInt16LE(fileName.length, 26);
    local.writeUInt16LE(localExtra.length, 28);
    await this.write(Buffer.concat([local, fileName, localExtra]));
    await this.write(body);
    // Central directory entry: zip64 extra for sizes or an offset past 4 GB.
    const far = offset >= ZIP64;
    const fields = [...(big ? [raw.length, body.length] : []), ...(far ? [offset] : [])];
    const extra = fields.length ? zip64Extra(fields) : Buffer.alloc(0);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(fields.length ? 45 : 20, 4);
    cd.writeUInt16LE(fields.length ? 45 : 20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(stored ? 0 : 8, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(big ? ZIP64 : body.length, 20);
    cd.writeUInt32LE(big ? ZIP64 : raw.length, 24);
    cd.writeUInt16LE(fileName.length, 28);
    cd.writeUInt16LE(extra.length, 30);
    cd.writeUInt32LE(far ? ZIP64 : offset, 42);
    this.central.push(Buffer.concat([cd, fileName, extra]));
    this.count++;
  }

  /** Writes the central directory (zip64 records when there are over 65,535 entries or 4 GB). */
  async finish(): Promise<void> {
    const start = this.offset;
    const dir = Buffer.concat(this.central);
    await this.write(dir);
    const zip64 = this.count >= 0xffff || start >= ZIP64 || dir.length >= ZIP64;
    if (zip64) {
      const rec = Buffer.alloc(56);
      rec.writeUInt32LE(0x06064b50, 0);
      rec.writeBigUInt64LE(44n, 4);
      rec.writeUInt16LE(45, 12);
      rec.writeUInt16LE(45, 14);
      rec.writeBigUInt64LE(BigInt(this.count), 24);
      rec.writeBigUInt64LE(BigInt(this.count), 32);
      rec.writeBigUInt64LE(BigInt(dir.length), 40);
      rec.writeBigUInt64LE(BigInt(start), 48);
      const recAt = this.offset;
      const loc = Buffer.alloc(20);
      loc.writeUInt32LE(0x07064b50, 0);
      loc.writeBigUInt64LE(BigInt(recAt), 8);
      loc.writeUInt32LE(1, 16);
      await this.write(Buffer.concat([rec, loc]));
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(Math.min(this.count, 0xffff), 8);
    end.writeUInt16LE(Math.min(this.count, 0xffff), 10);
    end.writeUInt32LE(Math.min(dir.length, ZIP64), 12);
    end.writeUInt32LE(Math.min(start, ZIP64), 16);
    await this.write(end);
  }
}

function zip64Extra(values: number[]): Buffer {
  const b = Buffer.alloc(4 + values.length * 8);
  b.writeUInt16LE(0x0001, 0);
  b.writeUInt16LE(values.length * 8, 2);
  values.forEach((v, i) => b.writeBigUInt64LE(BigInt(v), 4 + i * 8));
  return b;
}

function dosTime(d: Date): { time: number; date: number } {
  const y = Math.max(1980, d.getUTCFullYear());
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2),
    date: ((y - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}

/** A safe path segment: letters, digits and dashes (names can hold anything). */
export function slug(s: string, max = 60): string {
  const v = s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '');
  // Names Windows reserves for devices (con, aux, com1…) can't be files or folders there: suffixed so the export unpacks.
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(v)) return `${v}-`;
  return v || 'untitled';
}

export interface ExportResult {
  records: number;
  revisions: number;
  originals: number;
  /** Originals that could not be read (missing, unreadable, or failing their checksum). */
  missing: number;
  /** Values redacted on the way out (credentials found by today's rules). */
  redacted: number;
  jobs: number;
  /** Originals left out because they hold a credential by today's rules, or can't be checked (package-format.ts originalWithheld). */
  withheld: number;
  /** Rows left out whole because a credential appears only across their fields (package-format.ts cleaners). */
  withheldRows: number;
}

/** JSON lines written as entries of at most about this many characters (name, name.1, name.2, …). */
const PART_CHARS = 8_000_000;

/** Collects JSON lines and writes them as size-bounded zip entries. */
class JsonlParts {
  private lines: string[] = [];
  private size = 0;
  private part = 0;
  constructor(
    private readonly zip: ZipWriter,
    private readonly name: string,
    private readonly now: Date,
  ) {}
  async push(line: string): Promise<void> {
    if (this.size && this.size + line.length > PART_CHARS) await this.flush();
    this.lines.push(line);
    this.size += line.length + 1;
  }
  async flush(): Promise<void> {
    if (!this.lines.length && this.part) return;
    await this.zip.add(`${this.name}${this.part ? `.${this.part}` : ''}`, this.lines.length ? `${this.lines.join('\n')}\n` : '', this.now);
    this.lines = [];
    this.size = 0;
    this.part++;
  }
}

/** Writes the export to `out` (a file or an HTTP response). */
export async function writeExport(live: DB, config: Pick<Config, 'artifactsDir'>, out: Writable, opts: { originals: boolean; now?: Date }): Promise<ExportResult> {
  // Every table read from one snapshot of the bank (its own read-only connection), so records, revisions, links and the
  // rest agree with each other however long the stream takes and whatever is written meanwhile (QC339-3). An in-memory
  // database (tests) has no file to open again and is read as it is.
  const snapshot = live.memory || !live.name ? null : openSnapshot(live.name);
  try {
    return await writeExportFrom(snapshot ?? live, config, out, opts);
  } finally {
    if (snapshot) closeSnapshot(snapshot);
  }
}

async function writeExportFrom(db: DB, config: Pick<Config, 'artifactsDir'>, out: Writable, opts: { originals: boolean; now?: Date }): Promise<ExportResult> {
  const zip = new ZipWriter(out);
  const now = opts.now ?? new Date();
  const result: ExportResult = { records: 0, revisions: 0, originals: 0, missing: 0, redacted: 0, jobs: 0, withheld: 0, withheldRows: 0 };
  /** A value as written where no cleaner of the contract applies: every value redacted by today's rules. */
  const safe = (v: unknown, indent?: number): string => {
    const count = { n: 0 };
    const out = redactJsonValue(v, count);
    result.redacted += count.n;
    return JSON.stringify(out, null, indent);
  };
  /** Rows left out whole (a credential across their fields): listed in data/withheld.json. */
  const withheldRows: { what: string; id: string | null; reason: string }[] = [];
  /** A row as the package's cleaner leaves it (package-format.ts), or null where it is withheld. */
  const take = <T>(c: Cleaned<T>, what: string, id: string | null): T | null => {
    if ('withheld' in c) {
      withheldRows.push({ what, id, reason: c.withheld });
      result.withheldRows++;
      return null;
    }
    result.redacted += c.redacted;
    return c.row;
  };
  const live = "lifecycle_state NOT IN ('deleted', 'deletion_pending')";
  // The owner's records: not demo ones (is_fixture), nor ones being deleted.
  const exportable = `${live} AND is_fixture = 0`;
  const json = <T>(s: string | null, fallback: T): T => {
    try {
      return s ? (JSON.parse(s) as T) : fallback;
    } catch {
      return fallback;
    }
  };
  /** Rows of a query in pages by key (selected as id): few at a time, since bodies can be long. */
  const pageOf = <T extends { id: string }>(sql: string, key = 'id') => {
    const first = db.prepare(`${sql} ORDER BY ${key} LIMIT 25`);
    const next = db.prepare(`${sql.includes(' WHERE ') ? `${sql} AND` : `${sql} WHERE`} ${key} > ? ORDER BY ${key} LIMIT 25`);
    return function* (): Generator<T[]> {
      for (let rows = first.all() as T[]; rows.length; rows = next.all(rows[rows.length - 1]!.id) as T[]) yield rows;
    };
  };
  const names = new Map((db.prepare('SELECT id, name, kind FROM principals').all() as { id: string; name: string; kind: string }[]).map((p) => [p.id, p]));
  const used = new Set<string>();

  await zip.add(
    'README.md',
    [
      `# TensorBank export`,
      '',
      `Exported ${now.toISOString()}.`,
      '',
      '- `records/<project>/<title>--<id>.md`: every record (not ones being deleted) as Markdown, with its metadata in front matter.',
      '- `data/records.jsonl`: the same records as JSON lines, with tags (a large bank continues in records.jsonl.1, .2, …).',
      '- `data/revisions.jsonl`: every revision of every record, source versions and edits, with the original each came with (likewise continued).',
      '- `data/edges.jsonl`: links between records (derived_from, cites, relates_to, supersedes, contradicts), each with who asserted it (origin: owner, source, ai, agent or system), the app or bot that stated or proposed it, its confidence and why.',
      '- `data/commitments.jsonl`: commitments and decisions, with their status and your edits.',
      '- `data/review_events.jsonl`: the review history of every record (each review state you set, and when).',
      '- `data/jobs.json`: your repeatable jobs, each with every version (connections by name; never a grant, run or schedule).',
      '- `manifest.json`: what this package is (format, its version, the bank schema it came from) and what it holds.',
      '- `data/people/`: people and organizations with your notes and their other names (entities.jsonl), and where each is mentioned (mentions.jsonl).',
      '- `data/projects.json`: project aliases. `data/connections.json`: the apps and bots that saved records (names only).',
      opts.originals
        ? '- `originals/<sha256>.<ext>`: the stored originals (layer 1) of every record and revision, with their types in `data/originals.jsonl`. Any that could not be read, or are withheld, are listed in `data/originals-missing.json`.'
        : '- Originals are not included (export again with originals to add them).',
      '',
      'Credentials, sessions, tokens and keys are never exported: every value is redacted by the current rules on the way out; a row whose credential only shows across its fields is left out (listed in data/withheld.json); and an original is included only if its type can be checked and nothing is found in it. The format is documented in docs/package-format.md.',
      '',
    ].join('\n'),
    now,
  );

  // Records: Markdown files and JSON lines.
  const recordLines = new JsonlParts(zip, 'data/records.jsonl', now);
  /** Records written (their revisions, links, commitments and mentions follow them; none of a withheld one's). */
  const written = new Set<string>();
  const pendingOf = db.prepare('SELECT reason, sha256, since FROM lineage_pending WHERE record_id = ? ORDER BY reason, sha256');
  // Tags the owner removed (so a collector can't add one back: QC401-5), and which tasks wrote the record (so an
  // earlier commitments reading is still known as one: QC401-11; nothing of the worker or model).
  const exclusionsOf = db.prepare('SELECT tag FROM record_tag_exclusions WHERE record_id = ? ORDER BY tag');
  const tasksOf = db.prepare('SELECT DISTINCT task FROM enrichments WHERE record_id = ? UNION SELECT task FROM reading_provenance WHERE record_id = ? ORDER BY 1');
  const heldOf = db.prepare(
    // What holds a record from bots that a package doesn't carry (QC400-6): a brief proposal not accepted (agents.ts
    // notHeldBriefSql), a lesson adopted for one bot (lessonScopeSql). Imported held from every bot (owner-only).
    "SELECT EXISTS (SELECT 1 FROM brief_proposals WHERE record_id = ? AND state <> 'accepted') OR EXISTS (SELECT 1 FROM lesson_scopes WHERE record_id = ?) AS held",
  );
  for (const rows of pageOf<{ id: string } & Record<string, unknown>>(`SELECT ${PACKAGE_COLUMNS.records!.carried.join(', ')}, origin_principal_id FROM records WHERE ${exportable}`)()) {
    for (const { origin_principal_id: principal, ...r0 } of rows) {
      const id = r0.id;
      const who = typeof principal === 'string' ? names.get(principal) : undefined;
      // Cleaned as it is written (package-format.ts cleanRecord: K never carries a credential, even one stored before a
      // rule that now finds it, the stored-text sweep not yet run): one row, so the Markdown and the JSON line agree.
      const r = take(
        cleanRecord({
          ...(r0 as unknown as PackageRecord),
          tags: getTags(db, id) as PackageRecord['tags'],
          lineage_pending: pendingOf.all(id) as PackageRecord['lineage_pending'],
          tag_exclusions: (exclusionsOf.all(id) as { tag: string }[]).map((t) => t.tag),
          reading_tasks: (tasksOf.all(id, id) as { task: string }[]).map((t) => t.task).filter((t) => /^[a-z][a-z0-9-]{0,39}$/.test(t)),
          held_from_bots: (heldOf.get(id, id) as { held: number }).held === 1,
          written_by: who?.name ?? (r0.origin_kind === 'owner' ? 'owner' : null),
        }),
        'record',
        id,
      );
      if (!r) continue;
      const meta = {
        id: r.id,
        title: r.title,
        kind: r.kind,
        type: r.type,
        project: r.project,
        source: r.source,
        source_ref: r.source_ref,
        origin: r.origin_kind,
        written_by: r.written_by,
        review_state: r.review_state,
        lifecycle_state: r.lifecycle_state,
        tags: r.tags.map((t) => t.tag),
        pinned: r.pinned === 1,
        stale: r.stale === 1,
        original_sha256: r.original_sha256,
        source_created_at: r.source_created_at,
        source_modified_at: r.source_modified_at,
        created_at: r.created_at,
        updated_at: r.updated_at,
      };
      const folder = r.project ? slug(r.project, 50) : '_no-project';
      let path = `records/${folder}/${slug(r.title)}--${r.id}.md`;
      for (let i = 2; used.has(path); i++) path = `records/${folder}/${slug(r.title)}--${r.id}-${i}.md`;
      used.add(path);
      await zip.add(path, `---\n${YAML.stringify(meta)}---\n\n${r.body_md}\n`, new Date(r.updated_at));
      await recordLines.push(JSON.stringify(r));
      written.add(r.id);
      result.records++;
    }
  }
  await recordLines.flush();

  // Revisions (of exported records), with the original each came with.
  const revisionLines = new JsonlParts(zip, 'data/revisions.jsonl', now);
  for (const rows of pageOf<PackageRevision>(
    `SELECT ${PACKAGE_COLUMNS.revisions!.carried.map((c) => `v.${c}`).join(', ')} FROM revisions v JOIN records r ON r.id = v.record_id WHERE r.${live} AND r.is_fixture = 0`,
    'v.id',
  )()) {
    for (const x of rows) {
      if (!written.has(x.record_id)) continue;
      const v = take(cleanRevision(x), 'revision', x.id);
      if (!v) continue;
      await revisionLines.push(JSON.stringify(v));
      result.revisions++;
    }
  }
  await revisionLines.flush();

  /** Rows in pages by rowid: `sql` selects `rid` and filters with `AND <alias>.rowid > ?` at its end. */
  /** Rows in pages by rowid, each cleaned as the contract says (null: left out): `sql` selects `rid` and ends `AND <alias>.rowid > ?`. */
  const byRowid = async <T>(name: string, sql: string, clean: (row: Record<string, unknown>) => T | null) => {
    const parts = new JsonlParts(zip, name, now);
    const page = db.prepare(`${sql} ORDER BY rid LIMIT 500`);
    for (let after = 0; ; ) {
      const rows = page.all(after) as ({ rid: number } & Record<string, unknown>)[];
      if (!rows.length) break;
      for (const { rid: _rid, ...row } of rows) {
        const out = clean(row);
        if (out !== null) await parts.push(JSON.stringify(out));
      }
      after = rows[rows.length - 1]!.rid;
    }
    await parts.flush();
  };
  const cols = (table: string, alias: string) => PACKAGE_COLUMNS[table]!.carried.map((c) => `${alias}.${c}`).join(', ');
  // Links from exported records. One to a record not in the package (being deleted, or withheld) is written too: what
  // it rests on is gone, so the importer holds it (lineage_blocked) as this bank would (QC400-6).
  await byRowid('data/edges.jsonl', `SELECT e.rowid AS rid, ${cols('edges', 'e')} FROM edges e WHERE e.rowid > ?`, (e) =>
    written.has(e.src_id as string) ? take(cleanEdge({ ...(e as unknown as PackageEdge), dst_id: written.has(e.dst_id as string) ? (e.dst_id as string) : 'missing' }), 'link', null) : null,
  );
  // Commitments and decisions, and people, of exported records (with the owner's changes and the bookkeeping that keeps
  // them matched across readings: QC400-9/10).
  await byRowid(
    'data/commitments.jsonl',
    `SELECT c.rowid AS rid, ${cols('commitments', 'c')}
     FROM commitments c JOIN records s ON s.id = c.source_record_id WHERE s.${live}
       AND NOT EXISTS (SELECT 1 FROM records rr WHERE rr.id = c.result_record_id AND (rr.lifecycle_state IN ('deleted', 'deletion_pending') OR rr.review_state = 'rejected'))
       -- Nor one carried from an earlier reading that is rejected or being deleted (as every view hides it).
       AND ${PRIOR_READINGS_LIVE} AND c.rowid > ?`,
    (c) => {
      if (!written.has(c.source_record_id as string)) return null;
      const row = { ...(c as unknown as PackageCommitment), cites: json<string[]>(c.cites as string, []), result_record_id: written.has(c.result_record_id as string) ? (c.result_record_id as string) : null };
      return take(cleanCommitment(row), 'commitment', row.id);
    },
  );
  // A mention counts while its record and the reading it came from are live and not rejected (people.ts mentionFilter).
  const mentionLive = `NOT EXISTS (SELECT 1 FROM records rr WHERE rr.id = m.result_record_id AND (rr.lifecycle_state IN ('deleted', 'deletion_pending') OR rr.review_state = 'rejected'))`;
  const people = `EXISTS (SELECT 1 FROM entity_mentions m JOIN records s ON s.id = m.record_id WHERE m.entity_id = x.id AND s.${live} AND ${mentionLive})`;
  // Each person or organization with its other names and its mentions in exported records (each with every name and
  // quote the record used), so all of it is checked together as people.ts reads it (cleanPerson: QC401-1/12).
  const aliasesOf = db.prepare('SELECT alias FROM entity_aliases WHERE entity_id = ? ORDER BY alias_key');
  const mentionsOf = db.prepare(`SELECT ${cols('entity_mentions', 'm')} FROM entity_mentions m JOIN records s ON s.id = m.record_id WHERE m.entity_id = ? AND s.${live} AND ${mentionLive} ORDER BY m.record_id`);
  const namesOf = db.prepare('SELECT name, quote FROM entity_mention_names WHERE entity_id = ? AND record_id = ? ORDER BY name');
  const entityPage = db.prepare(`SELECT x.rowid AS rid, ${cols('entities', 'x')} FROM entities x WHERE (x.owner_set = 1 OR ${people}) AND x.rowid > ? ORDER BY rid LIMIT 200`);
  const entityLines = new JsonlParts(zip, 'data/people/entities.jsonl', now);
  const mentionLines = new JsonlParts(zip, 'data/people/mentions.jsonl', now);
  for (let after = 0; ; ) {
    const rows = entityPage.all(after) as ({ rid: number } & Record<string, unknown>)[];
    if (!rows.length) break;
    for (const { rid: _rid, ...x } of rows) {
      const entity: PackageEntity = {
        ...(x as unknown as PackageEntity),
        note_cites: json<string[]>(x.note_cites as string, []),
        note_names: json<string[]>(x.note_names as string, []),
        aliases: (aliasesOf.all(x.id) as { alias: string }[]).map((a) => a.alias),
      };
      const mentions = (mentionsOf.all(entity.id) as PackageMention[])
        .filter((m) => written.has(m.record_id))
        .map((m) => ({ ...m, result_record_id: m.result_record_id && written.has(m.result_record_id) ? m.result_record_id : null, names: namesOf.all(entity.id, m.record_id) as PackageMention['names'] }));
      const p = take(cleanPerson(entity, mentions), 'person', entity.id);
      if (!p) continue;
      await entityLines.push(JSON.stringify(p.entity));
      for (const m of p.mentions) await mentionLines.push(JSON.stringify(m));
      for (let i = 0; i < p.dropped; i++) withheldRows.push({ what: 'mention', id: entity.id, reason: 'its words, alone or with its entry, hold a credential' });
      result.withheldRows += p.dropped;
    }
    after = rows[rows.length - 1]!.rid;
  }
  await entityLines.flush();
  await mentionLines.flush();
  // Review history (K): each record's review states, as the owner set them, in order.
  await byRowid('data/review_events.jsonl', `SELECT e.rowid AS rid, ${cols('review_events', 'e')} FROM review_events e WHERE e.rowid > ?`, (e) => (written.has(e.record_id as string) ? e : null));
  // Repeatable jobs (jobs.ts): each with every version, portable (connections by name; no grant, runs or schedule).
  const jobs = (db.prepare('SELECT id FROM jobs ORDER BY created_at, id').all() as { id: string }[])
    .map((j) => {
      const e = exportJob(db, j.id) as { name: string; kind: PackageJob['kind']; versions: PackageJob['versions'] };
      return take(cleanJob({ name: e.name, kind: e.kind, versions: e.versions }), 'job', null);
    })
    .filter((j): j is PackageJob => j !== null);
  await zip.add('data/jobs.json', JSON.stringify(jobs, null, 2), now);
  result.jobs = jobs.length;
  const aliases = (db.prepare('SELECT alias, canonical, created_at FROM project_aliases ORDER BY alias_folded').all() as { alias: string; canonical: string | null; created_at: string }[])
    .map((a) => take(cleanProjectAlias(a), 'project alias', null))
    .filter((a) => a !== null);
  await zip.add('data/projects.json', JSON.stringify({ aliases }, null, 2), now);
  await zip.add('data/connections.json', safe([...names.values()].map((p) => ({ name: p.name, kind: p.kind })), 2), now);

  if (opts.originals) {
    // Every original an exported record or one of its revisions (an earlier or a held version) came with.
    const missing: { sha256: string; reason: string }[] = [];
    const listed = new JsonlParts(zip, 'data/originals.jsonl', now);
    for (const a of db
      .prepare(
        `SELECT a.* FROM artifacts a WHERE a.sha256 IN (
           SELECT original_sha256 FROM records WHERE ${exportable} AND original_sha256 IS NOT NULL
           UNION SELECT v.original_sha256 FROM revisions v JOIN records r ON r.id = v.record_id WHERE r.${live} AND r.is_fixture = 0 AND v.original_sha256 IS NOT NULL)
         ORDER BY a.sha256`,
      )
      .all() as ArtifactRow[]) {
      let bytes: Buffer;
      try {
        bytes = readArtifact(config.artifactsDir, a); // checks the checksum too
      } catch (err) {
        missing.push({ sha256: a.sha256, reason: err instanceof Error && /checksum|sha|integrity/i.test(err.message) ? 'failed its checksum' : 'could not be read' });
        continue;
      }
      // Only an original today's rules can read and find nothing in travels (as the stored-text sweep keeps only those):
      // one holding a credential, or one that can't be checked (a binary or a table that can't be read), is left out and
      // listed, since it can't be redacted and stay the original its checksum names (QC400-3).
      const mime = originalMime(a.mime);
      const why = ORIGINAL_EXT[mime] ? originalWithheld(bytes, a.mime) : 'its type can’t be checked for credentials';
      if (why) {
        missing.push({ sha256: a.sha256, reason: `withheld: ${why}` });
        result.withheld++;
        continue;
      }
      await zip.add(`originals/${a.sha256}.${ORIGINAL_EXT[mime]}`, bytes, new Date(a.created_at));
      // Its type and name as stored (QC400-16), so it comes back as the same kind of file.
      await listed.push(safe({ sha256: a.sha256, mime, filename: a.filename === null ? null : redactSecrets(a.filename).text, created_at: a.created_at }));
      result.originals++;
    }
    await listed.flush();
    if (missing.length) await zip.add('data/originals-missing.json', JSON.stringify(missing, null, 2), now);
    result.missing = missing.length - result.withheld;
  }
  if (withheldRows.length) await zip.add('data/withheld.json', JSON.stringify(withheldRows, null, 2), now);
  // The package's manifest (docs/package-format.md): what it is, from which schema, and what it holds. Written last,
  // with the counts; a reader finds it by name.
  await zip.add(
    'manifest.json',
    JSON.stringify(
      {
        format: PACKAGE_FORMAT,
        format_version: PACKAGE_FORMAT_VERSION,
        schema_version: schemaVersion(db),
        exported_at: now.toISOString(),
        originals: opts.originals,
        counts: { records: result.records, revisions: result.revisions, originals: result.originals, jobs: result.jobs },
        redacted_on_export: result.redacted,
        originals_withheld: result.withheld,
        rows_withheld: result.withheldRows,
      },
      null,
      2,
    ),
    now,
  );
  await zip.finish();
  return result;
}
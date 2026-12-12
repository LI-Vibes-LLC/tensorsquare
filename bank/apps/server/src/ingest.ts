import * as z from 'zod';
import { dropUnusedArtifact, storeArtifact } from './artifacts.js';
import { audit } from './audit.js';
import type { Config } from './config.js';
import type { DB } from './db/db.js';
import { DelimitedError, redactDelimited } from './csv.js';
import { isTombstone } from './deletion.js';
import { collectionPaused } from './settings.js';
import { canonicalProject, citeFromOriginalText, citeIds, clearOverflow, holdOlderCitations, ingestSourceItem, RecordError, RECORD_LIMITS, syncCitations, withoutNul } from './records.js';
import { admitItem, sourceRule } from './sources.js';
import { findSecrets, hasDuplicateKeys, parseJsonLossless, redactJsonValue, redactSecrets, redactTitleAndBody, safeErrorText } from './secrets.js';
import { memoizedBytes, MEMO_LIMITS } from './textmemo.js';
import { indexColumns } from './search/indexer.js';
import { callsUncitedTool, recordIdsIn } from './textrefs.js';

// Collector ingestion (protocol v1). A collector sends newline-delimited JSON items; each becomes
// or updates one source record (idempotent per source + source_ref). For now collectors reach the
// server over the owner's pinned SSH connection and pipe batches to `tensorbank ingest:batch`, so
// no ingestion endpoint is exposed publicly. Tailscale enrollment replaces this later (DEC-14).

export const INGEST_PROTOCOL = 1;
const MAX_ORIGINAL_B64 = 90_000_000;

/**
 * Originals whose content redactOriginal can check: UTF-8 plain text (Markdown, CSV, source code),
 * JSON, JSON Lines and JSON text sequences. Not HTML or XML (entities can spell a credential the
 * rules only recognise decoded), and no other character set (UTF-16 text reads as noise to them).
 */
export const REDACTABLE_MIME = /^(text\/(plain|markdown|csv|tab-separated-values|x-[\w.+-]+)|application\/(json|x-ndjson|ndjson|jsonl|x-jsonl|x-ldjson|json-seq))(\s*;\s*charset=utf-?8)?$/i;

/** Whether bytes are UTF-8 text (no NULs, valid sequences), as the redactor reads them. */
export function isUtf8Text(b: Buffer): boolean {
  if (b.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(b);
    return true;
  } catch {
    return false;
  }
}

const Item = z.object({
  source: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  source_ref: z.string().min(1).max(500),
  type: z.string().trim().min(1).max(RECORD_LIMITS.typeMax),
  title: z.string().trim().min(1).max(RECORD_LIMITS.titleMax),
  project: z.string().trim().max(RECORD_LIMITS.projectMax).nullable().optional(),
  body_md: z.string().max(RECORD_LIMITS.bodyMax),
  tags: z.array(z.string().max(100)).max(RECORD_LIMITS.tagsMax).optional(),
  source_created_at: z.iso.datetime({ offset: true }).nullable().optional(),
  source_modified_at: z.iso.datetime({ offset: true }).nullable().optional(),
  /** The source exactly as the collector read it (after its own redaction), base64. */
  original_b64: z.string().max(MAX_ORIGINAL_B64).optional(),
  original_mime: z.string().max(100).optional(),
  original_name: z.string().max(200).optional(),
  /** Every record id the source named before the collector redacted it (ids are never secrets), and whether that is all. */
  refs: z.array(z.string().regex(/^rec_[0-9a-z]{26}$/)).max(60_000).optional(),
  refs_complete: z.boolean().optional(),
}).refine((i) => !i.original_b64 || (i.original_mime !== undefined && REDACTABLE_MIME.test(i.original_mime)), {
  // An original is stored only in a form whose credentials can be redacted: text or JSON. Bytes
  // of any other (or no) declared type would be kept as they are.
  message: 'original_mime must be a text or JSON type (text/*, application/json, application/x-ndjson, …) for an original to be kept',
});

// Credentials are replaced before anything is stored (src/secrets.ts). Collectors redact too;
// this is the backstop.
export { redactSecrets };

/**
 * Redacts an original before it is stored. JSON (Lines) is redacted value by value, including any
 * value under a secret-named key ({"password": "..."}), because raw-text patterns miss values whose
 * quotes are escaped in JSON; other text is redacted as text. Binary originals are stored as they are.
 */
export function redactOriginal(bytes: Buffer, mime: string): { bytes: Buffer; count: number } {
  // A large original's result is kept by its bytes' hash and type (textmemo.ts): checked once (prewarm.ts's worker).
  // So is its refusal (an original that can't be read): it is refused again from that, never scanned again.
  const r = memoizedBytes<{ bytes: Buffer; count: number } | { refused: string; code: string }>('redactOriginal', bytes, mime, () => {
    try {
      return redactOriginalUncached(bytes, mime);
    } catch (err) {
      if (err instanceof RecordError) return { refused: err.message, code: err.code };
      throw err;
    }
  });
  if ('refused' in r) throw new RecordError(r.refused, r.code as ConstructorParameters<typeof RecordError>[1]);
  return r;
}

function redactOriginalUncached(bytes: Buffer, mime: string): { bytes: Buffer; count: number } {
  const isJson = /json/i.test(mime);
  if (!isJson && !/^text\//i.test(mime)) return { bytes, count: 0 };
  const text = bytes.toString('utf8');
  if (!isJson) {
    // A table: the cells of credential-named columns first (csv.ts), then the text rules.
    let table = { text, count: 0 };
    const sep = /^text\/csv/i.test(mime) ? ',' : /^text\/tab-separated-values/i.test(mime) ? '\t' : null;
    if (sep) {
      try {
        table = redactDelimited(text, sep);
      } catch (err) {
        if (err instanceof DelimitedError) throw new RecordError(`The table original can't be read (${err.message.toLowerCase()}); it was not stored.`);
        throw err;
      }
    }
    const r = redactSecrets(table.text);
    const count = table.count + r.count;
    return count ? { bytes: Buffer.from(r.text, 'utf8'), count } : { bytes, count: 0 };
  }
  const count = { n: 0 };
  const done = (out: string) => (count.n ? { bytes: Buffer.from(out, 'utf8'), count: count.n } : { bytes, count: 0 });
  // JSON units that can't be redacted field by field are replaced whole (fail closed): plain-text
  // rules would miss {"password": 123456, for example.
  //  - a repeated member name: the parser hides every copy but the last from redaction;
  //  - not JSON (cut short by a crash, trailing text) or too deeply nested to redact.
  const DUPLICATES = '"[REDACTED:duplicate-keys]"';
  const UNPARSEABLE = '"[REDACTED:unparseable]"';
  const isJsonText = (s: string): boolean => {
    try {
      JSON.parse(s); // no reviver: V8 parses iteratively, so depth alone doesn't fail here
      return true;
    } catch {
      return false;
    }
  };
  /** One JSON unit: unchanged (null), re-encoded after redaction, or replaced by a marker. */
  const redactUnit = (json: string, indent?: number): string | null => {
    if (!isJsonText(json)) {
      count.n++;
      return UNPARSEABLE;
    }
    if (hasDuplicateKeys(json)) {
      count.n++;
      return DUPLICATES;
    }
    const before = count.n;
    try {
      const v = redactJsonValue(parseJsonLossless(json), count);
      return count.n === before ? null : JSON.stringify(v, null, indent);
    } catch {
      count.n = before + 1; // too deep to walk safely (RangeError)
      return UNPARSEABLE;
    }
  };
  // JSON text sequences (RFC 7464): every record is RS (0x1E), a JSON text, then LF.
  if (/json-seq/i.test(mime)) {
    const out = text.split('\x1e').map((seg) => {
      if (!seg.trim()) return seg;
      const r = redactUnit(seg);
      return r === null ? seg : `${r}\n`;
    });
    return done(out.join('\x1e'));
  }
  // A single JSON document (often pretty-printed over many lines) is decoded whole; if the text
  // isn't one document it is treated as JSON Lines.
  if (!/ndjson|jsonl|x-ldjson/i.test(mime) && isJsonText(text)) {
    return done(redactUnit(text, 2) ?? text);
  }
  const lines = text.split('\n');
  const nonblank = lines.flatMap((l, i) => (l.trim() ? [i] : []));
  const bad = nonblank.filter((i) => !isJsonText(lines[i]!));
  // Only a last line cut short (a crash mid-write) is replaced on its own. An invalid line
  // anywhere else means the text may be one value spread over lines ({\n"password":\n123456\n),
  // whose valid-looking lines would lose their field: the whole document is replaced.
  if (bad.length > 1 || (bad.length === 1 && bad[0] !== nonblank.at(-1))) {
    count.n = 1;
    return done(UNPARSEABLE);
  }
  return done(lines.map((line) => (line.trim() ? (redactUnit(line) ?? line) : line)).join('\n'));
}

export interface IngestResult {
  line: number;
  source_ref?: string;
  /**
   * rejected: the item itself is invalid (don't resend as is); error: temporary, retry later; skipped: its
   * source's rule (Sources) doesn't take it (ask again later: the rule may change); deferred: its source is
   * paused (send it again once it isn't).
   */
  /** deleted: the owner deleted it in TensorBank; record_id is its tombstone (a collector sends it again only if it changes, or after a long while). */
  status: 'created' | 'updated' | 'unchanged' | 'held' | 'rejected' | 'error' | 'skipped' | 'deferred' | 'deleted';
  record_id?: string;
  redactions?: number;
  error?: string;
}

/** The tombstone of a source item the owner deleted (deletion.ts isTombstone), if there is one. */
function tombstoneId(db: DB, source: string, sourceRef: string): string | null {
  if (!isTombstone(db, source, sourceRef)) return null;
  return (db.prepare("SELECT id FROM records WHERE source = ? AND source_ref = ? AND kind = 'source'").get(source, sourceRef) as { id: string } | undefined)?.id ?? null;
}

/** Collection was paused while an item was being stored (it is deferred; its original, if new, goes again). */
class CollectionPaused extends Error {}
/** The source's rule changed while an item was being prepared, so it isn't admitted now. */
class NotAdmitted extends Error {
  constructor(
    readonly status: Exclude<ReturnType<typeof admitItem>, { ok: true }>['status'],
    reason: string,
  ) {
    super(reason);
  }
}

/** Ingests one batch of NDJSON items. Each line succeeds or fails on its own. */
export function ingestBatch(db: DB, config: Pick<Config, 'artifactsDir'>, ndjson: string, collector: string): IngestResult[] {
  // The collector name becomes the audit actor; never store one that is (or holds) a credential.
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(collector) || findSecrets(collector).length) {
    throw new Error('Invalid collector name (lowercase letters, digits and hyphens; not a credential).');
  }
  const results: IngestResult[] = [];
  const lines = ndjson.split('\n');
  lines.forEach((raw, i) => {
    if (!raw.trim()) return;
    const line = i + 1;
    let item: z.infer<typeof Item>;
    try {
      item = Item.parse(JSON.parse(raw));
    } catch (err) {
      results.push({ line, status: 'rejected', error: err instanceof z.ZodError ? redactSecrets(err.issues[0]?.message ?? 'invalid item').text : 'invalid JSON' });
      return;
    }
    // Identifiers and metadata are stored and shown as-is, so a credential there rejects the item.
    // The result omits source_ref: it may be the credential.
    const metaSecrets = findSecrets([item.source, item.source_ref, item.type, item.project ?? '', item.original_name ?? '', item.original_mime ?? '', ...(item.tags ?? [])].join('\n'));
    if (metaSecrets.length) {
      results.push({ line, status: 'rejected', error: `Item metadata contains ${metaSecrets.join(' and ')}; it was not stored.` });
      return;
    }
    // All automatic collection paused (Settings, or after a restore): held by the collector and sent again later.
    // Read for every item (the owner may pause while a long batch runs), and again as it commits.
    if (collectionPaused(db)) {
      results.push({ line, source_ref: item.source_ref, status: 'deferred', error: 'Collection is paused in TensorBank.' });
      return;
    }
    // The source's rule (Sources): off, paused, outside its projects or too small, the item isn't stored.
    const admitted = admitItem(sourceRule(db, item.source), { project: canonicalProject(db, item.project?.trim() || null), chars: item.body_md.length });
    if (!admitted.ok) {
      results.push({ line, source_ref: item.source_ref, status: admitted.status, error: admitted.reason });
      return;
    }
    // Deleted by the owner: nothing of it is stored again (not even its original), and the collector moves on.
    const tombstone = tombstoneId(db, item.source, item.source_ref);
    if (tombstone) {
      results.push({ line, source_ref: item.source_ref, status: 'deleted', record_id: tombstone });
      return;
    }
    let originalSha256: string | null = null;
    try {
      const { title, body } = redactTitleAndBody(item.title, item.body_md);
      let originalRedactions = 0;
      let originalText: string | null = null;
      let pendingOriginal: { bytes: Buffer; mime: string } | null = null;
      if (item.original_b64) {
        const mime = item.original_mime ?? 'application/octet-stream';
        const bytes = Buffer.from(item.original_b64, 'base64');
        // What the declared type says must be what the bytes are: UTF-8 text the redactor can read.
        if (!isUtf8Text(bytes)) {
          results.push({ line, source_ref: item.source_ref, status: 'rejected', error: 'The original is not UTF-8 text; it was not stored.' });
          return;
        }
        const original = redactOriginal(bytes, mime);
        originalRedactions = original.count;
        // Scanned for the records it names as sent: redaction can drop a whole unit it can't read safely (duplicate
        // keys), and record ids are never secrets. Only the redacted original is stored.
        originalText = bytes.toString('utf8');
        pendingOriginal = { bytes: original.bytes, mime };
      }
      // A large item's costly checks run here, before the write transaction opens (their answers kept by text:
      // textmemo.ts), so the database isn't locked against everyone else while they run: the index copy's check of the
      // text as it will be stored, and the references the text and its original name.
      if (body.text.length >= MEMO_LIMITS.minChars || item.body_md.length >= MEMO_LIMITS.minChars || (originalText?.length ?? 0) >= MEMO_LIMITS.minChars) {
        const storedTitle = withoutNul(title.text);
        const storedBody = withoutNul(body.text);
        indexColumns(storedTitle, storedBody);
        // The exact texts the transaction reads for references (records.ts: title and text joined by a line break, as
        // stored, as given, and as sent before redaction for syncCitations below), each once.
        const titles = new Set([title.text, storedTitle, title.text.trim(), storedTitle.trim(), item.title]);
        const bodies = new Set([body.text, storedBody, item.body_md]);
        for (const t of titles) {
          for (const b of bodies) {
            recordIdsIn(`${t}\n${b}`);
            callsUncitedTool(`${t}\n${b}`);
          }
        }
        if (originalText) {
          recordIdsIn(originalText);
          callsUncitedTool(originalText);
        }
      }
      // The record and the dependencies its whole original names (beyond what the rendered body kept)
      // commit together: no reader sees the conversation without them, and a failure stores neither.
      const out = db
        .transaction(() => {
          // Checked again as the item commits (another process may have changed them meanwhile): all collection
          // paused, and this source's rule (paused, off, the project excluded).
          if (collectionPaused(db)) throw new CollectionPaused();
          const again = admitItem(sourceRule(db, item.source), { project: canonicalProject(db, item.project?.trim() || null), chars: item.body_md.length });
          if (!again.ok) throw new NotAdmitted(again.status, again.reason);
          // The original stored in the same transaction as the record or revision that keeps it: another process's
          // clean-up (dropUnusedArtifact) can never find it unreferenced in between.
          if (pendingOriginal) originalSha256 = storeArtifact(db, config.artifactsDir, pendingOriginal.bytes, { mime: pendingOriginal.mime, filename: item.original_name ?? null }).sha256;
          const stored = ingestSourceItem(db, {
            source: item.source,
            sourceRef: item.source_ref,
            type: item.type,
            title: title.text,
            bodyMd: body.text,
            project: item.project ?? null,
            originalSha256,
            tags: item.tags ?? [],
            sourceCreatedAt: item.source_created_at ?? null,
            sourceModifiedAt: item.source_modified_at ?? null,
          });
          // What the original names, as sent, becomes dependencies; it can't stand for a complete reference set (the
          // collector redacted it first), so only a complete manifest from the collector clears an overflow.
          if (originalSha256 && originalText !== null) citeFromOriginalText(db, stored.recordId, originalSha256, originalText);
          // A complete manifest may name no records (collectors before 1.3.1 left an empty list out): still complete.
          // What the title and body name as sent, before redaction (a value it removes can take a record id or a tool's name
          // with it; ids are never secrets): dependencies and their dating, and private context, as for the stored text.
          syncCitations(db, stored.recordId, item.title, item.body_md);
          const refs = item.refs ?? (item.refs_complete ? [] : undefined);
          if (refs) {
            citeIds(db, stored.recordId, refs);
            // Dated as the body's citations are (records.ts holdOlderCitations), before any overflow is lifted below.
            holdOlderCitations(db, stored.recordId, null, refs);
          }
          // A complete manifest answers an overflow only for the version the record shows: not a held one (an owner's edit
          // is shown), nor an older one (clearOverflow also refuses a record the owner overrode).
          if (item.refs_complete && refs && stored.status !== 'held' && !(stored.status === 'unchanged' && stored.stale)) clearOverflow(db, stored.recordId);
          return stored;
        })
        .immediate();
      // Deleted meanwhile (its tombstone answered inside the transaction): said so, as above.
      const status = out.status === 'unchanged' && tombstoneId(db, item.source, item.source_ref) ? 'deleted' : out.status;
      results.push({ line, source_ref: item.source_ref, status, record_id: out.recordId, redactions: title.count + body.count + originalRedactions });
    } catch (err) {
      if (err instanceof CollectionPaused) {
        results.push({ line, source_ref: item.source_ref, status: 'deferred', error: 'Collection is paused in TensorBank.' });
        return;
      }
      if (err instanceof NotAdmitted) {
        results.push({ line, source_ref: item.source_ref, status: err.status, error: err.message });
        return;
      }
      // The item's own problem (RecordError) is a rejection: sending it again won't help. Anything
      // else (disk, database) is a temporary error the collector retries later.
      if (err instanceof RecordError) results.push({ line, source_ref: item.source_ref, status: 'rejected', error: err.message.slice(0, 300) });
      else {
        console.error(JSON.stringify({ level: 'error', msg: 'ingest item failed', error: safeErrorText(err) }));
        results.push({ line, source_ref: item.source_ref, status: 'error', error: 'Temporary server error; the collector will retry.' });
      }
    } finally {
      // An original stored for an item that then wasn't kept (deleted meanwhile, unchanged, refused, failed) goes
      // again, unless a record or revision uses it.
      // A cleanup that fails (the database busy) never costs the batch its results: the hourly sweep catches it.
      if (originalSha256) {
        try {
          dropUnusedArtifact(db, originalSha256);
        } catch {
          // sweepUnusedArtifacts (deletion.ts purge) queues it later
        }
      }
    }
  });
  const counts = results.reduce<Record<string, number>>((acc, r) => ((acc[r.status] = (acc[r.status] ?? 0) + 1), acc), {});
  const outcome = counts.error ? 'error' : counts.rejected ? 'rejected' : 'ok';
  audit(db, { actor: `collector:${collector.slice(0, 40)}`, action: 'ingest.batch', outcome, detail: { protocol: INGEST_PROTOCOL, ...counts } });
  return results;
}

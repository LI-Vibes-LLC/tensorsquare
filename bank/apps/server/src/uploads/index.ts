import fs from 'node:fs';
import { Readable } from 'node:stream';
import { dropUnusedArtifact, MAX_ARTIFACT_BYTES, storeArtifact } from '../artifacts.js';
import { audit } from '../audit.js';
import type { Config } from '../config.js';
import type { DB } from '../db/db.js';
import { redactOriginal } from '../ingest.js';
import { citeFromOriginalText, getRecord, ingestSourceItem, insertRecord, LINEAGE_INCOMPLETE_TAG, normalizeTags, RECORD_LIMITS, syncCitations } from '../records.js';
import { findSecrets, redactSecrets, safeErrorText } from '../secrets.js';
import { newId, nowIso, sha256hex } from '../util.js';
import { ExportError, jsonArrayEntries, renderConversation, type ExportConversation } from './chatgpt-export.js';
import { isClaudeConversation, renderClaudeConversation } from './claude-export.js';
import { binaryFormat, extractDocument, storable, UploadError, type Extracted } from './extract.js';
import { looksLikeZip, openZipFile, ZipError } from './zip.js';
import { admitItem, sourceRule } from '../sources.js';
import { isTombstone } from '../deletion.js';
import { markProjectKept } from '../projects.js';

// Uploads from the admin GUI: files and folders (one record per file), and a ChatGPT data export
// (one record per conversation). Credentials are redacted before anything is stored, as for
// collected sessions; the uploaded file is kept as the record's original.

export const UPLOAD_SOURCE = 'upload';
export const EXPORT_SOURCE = 'chatgpt-export';
/** Conversations from a Claude.ai data export (same upload; told apart per conversation). */
export const CLAUDE_EXPORT_SOURCE = 'claude-export';

export const UPLOAD_LIMITS = {
  /** One uploaded file. */
  fileBytes: 50 << 20,
  /** A ChatGPT data export (the ZIP, images included). */
  exportBytes: 8 * 1024 ** 3,
  /** conversations.json inside it, uncompressed: all its parts together. */
  conversationsBytes: 4 * 1024 ** 3,
  /** Conversations in one export, all parts together. */
  conversations: 500_000,
  /** conversations-NNN.json parts in one export. */
  parts: 200,
  /**
   * Conversations held before they are stored: one (each is stored as soon as it is read, so memory
   * holds at most one conversation however large the export).
   */
  batch: 1,
};

export interface UploadOptions {
  name: string;
  /** Where it was in the folder uploaded (a/b/c.md), if any. */
  relPath?: string | null;
  project?: string | null;
  tags?: string[];
  /** The owner vouches for it: stored confirmed. */
  confirmed?: boolean;
}

export type UploadOutcome =
  | { status: 'created'; record_id: string; title: string; redactions: number }
  | { status: 'duplicate'; record_id: string; title: string }
  | { status: 'rejected'; error: string };

/** Uploads were paused or turned off while a file was being read. */
class UploadsStopped extends Error {}

/** Stores one uploaded file as a record (unless the same file is already in the bank). */
export async function ingestUpload(db: DB, config: Pick<Config, 'artifactsDir'>, bytes: Buffer, opts: UploadOptions): Promise<UploadOutcome> {
  if (sourceRule(db, UPLOAD_SOURCE).mode !== 'collect') return { status: 'rejected', error: "Uploads are paused or turned off in TensorBank's Sources." };
  const name = opts.name.trim().slice(0, 200) || 'upload';
  const relPath = opts.relPath?.trim().slice(0, 500) || null;
  const project = opts.project?.trim() || null;
  if (project && project.length > RECORD_LIMITS.projectMax) return { status: 'rejected', error: `Project names are at most ${RECORD_LIMITS.projectMax} characters.` };
  let tags: string[];
  try {
    tags = normalizeTags([...(opts.tags ?? []), UPLOAD_SOURCE]);
  } catch (err) {
    return { status: 'rejected', error: err instanceof Error ? err.message : 'Invalid tags' };
  }
  // Names, folders, projects and tags are stored and shown as they are: a credential there refuses
  // the file. Tags are checked as typed too (normalising strips what the rules recognise).
  const metaSecrets = findSecrets([name, relPath ?? '', project ?? '', ...(opts.tags ?? []), ...tags].join('\n'));
  if (metaSecrets.length) return { status: 'rejected', error: `The file's name, folder, project or tags contain ${metaSecrets.join(' and ')}; it was not stored.` };
  if (bytes.length > UPLOAD_LIMITS.fileBytes) return { status: 'rejected', error: `Files are at most ${UPLOAD_LIMITS.fileBytes >> 20} MB.` };
  let doc;
  try {
    doc = await extractDocument(name, bytes);
  } catch (err) {
    if (err instanceof UploadError) return { status: 'rejected', error: redactSecrets(err.message).text };
    throw err;
  }
  const ref = `sha256:${sha256hex(bytes)}`;
  const existing = db.prepare("SELECT id, title FROM records WHERE source = ? AND source_ref = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')").get(UPLOAD_SOURCE, ref) as
    | { id: string; title: string }
    | undefined;
  if (existing) return { status: 'duplicate', record_id: existing.id, title: existing.title };
  // The owner deleted this file: it stays out (nothing is written) until allowed back in from its record. From here
  // to the record's transaction nothing awaits, so no deletion can come between.
  if (isTombstone(db, UPLOAD_SOURCE, ref)) return { status: 'rejected', error: 'This file was deleted from TensorBank. To upload it again, open its deleted record and allow it back in.' };
  const text = storable(doc);
  let kept: ReturnType<typeof keptOriginal>;
  try {
    kept = keptOriginal(bytes, doc, text.full, name);
  } catch (err) {
    if (err instanceof UploadError) return { status: 'rejected', error: err.message };
    throw err;
  }
  const keptSha = sha256hex(kept.bytes);
  const notes = [relPath && relPath !== name ? `Uploaded from \`${redactSecrets(relPath).text.replaceAll('`', "'")}\`` : '', kept.note].filter(Boolean);
  const header = notes.length ? `*${notes.join(' · ')}*\n\n` : '';
  const store = db.transaction((): string => {
    const again = db.prepare("SELECT id FROM records WHERE source = ? AND source_ref = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')").get(UPLOAD_SOURCE, ref) as { id: string } | undefined;
    if (again) return again.id;
    // Uploads paused or turned off while the file was being read: nothing is stored.
    if (sourceRule(db, UPLOAD_SOURCE).mode !== 'collect') throw new UploadsStopped();
    // The original stored in the record's own transaction (no other process's clean-up can find it unreferenced).
    const art = storeArtifact(db, config.artifactsDir, kept.bytes, { mime: kept.mime, filename: kept.name });
    const created = insertRecord(db, {
      kind: 'source',
      type: 'document',
      title: text.title,
      project,
      source: UPLOAD_SOURCE,
      sourceRef: ref,
      originalSha256: art.sha256,
      bodyMd: header + text.body,
      originKind: 'source',
      actor: 'owner',
      tags: [...tags, doc.format],
      tagOrigin: 'owner',
      // Ticked confirmed on upload, it is; otherwise as the Uploads rule (Sources) says.
      reviewState: opts.confirmed ? 'confirmed' : undefined,
    });
    // A project the owner filed it under is theirs: never asked about as a new name (projects.ts newProjectNames).
    markProjectKept(db, getRecord(db, created)?.project);
    // Records it cites ([rec_…]) bound who may read it, as for every other source (records.ts).
    syncCitations(db, created, text.title, header + text.body);
    // And what the whole document names, beyond the part kept as the body.
    // What the whole file names, decoded and before redaction or conversion (which can drop a value and an id with
    // it; ids aren't secrets): extract.ts Extracted.cites.
    syncCitations(db, created, doc.title, doc.cites);
    return created;
  });
  let id: string;
  try {
    id = store.immediate();
  } catch (err) {
    dropUnusedArtifact(db, keptSha); // the original written for it goes again (unless another record keeps it)
    if (err instanceof UploadsStopped) return { status: 'rejected', error: "Uploads are paused or turned off in TensorBank's Sources." };
    throw err;
  }
  const redactions = text.redactions + kept.redactions;
  audit(db, { actor: 'owner', action: 'upload.file', target: id, outcome: 'ok', detail: { format: doc.format, bytes: bytes.length, redactions } });
  return { status: 'created', record_id: id, title: getRecord(db, id)?.title ?? text.title, redactions };
}

/**
 * The original kept with a record: a text file as it was (redacted value by value); for a PDF or
 * Word file, the redacted text instead, because the binary file can hold text TensorBank can't
 * check for credentials (metadata, embedded objects, images).
 */
export function keptOriginal(bytes: Buffer, doc: Pick<Extracted, 'mime' | 'format'>, redactedText: string, name: string): { bytes: Buffer; mime: string; name: string; note: string; redactions: number } {
  if (binaryFormat(doc.format)) {
    // The whole extracted text (redacted), not the record's shortened body.
    const text = Buffer.from(redactedText, 'utf8');
    if (text.length > MAX_ARTIFACT_BYTES) throw new UploadError('The text in this file is too large to keep.');
    return { bytes: text, mime: 'text/markdown', name: `${name.slice(0, 190)}.md`, note: `text from ${doc.format === 'pdf' ? 'a PDF' : doc.format === 'html' ? 'a web page' : 'a Word file'}; the file itself isn't kept`, redactions: 0 };
  }
  const o = redactOriginal(bytes, doc.mime);
  return { bytes: o.bytes, mime: doc.mime, name, note: '', redactions: o.count };
}

// ------------------------------------------------------------------ ChatGPT data export

export interface ExportJob {
  id: string;
  state: 'running' | 'done' | 'failed';
  started_at: string;
  finished_at: string | null;
  file: string;
  conversations: number;
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  failed: number;
  redactions: number;
  error: string | null;
}

const jobs = new Map<string, ExportJob>();

export function exportJob(id: string): ExportJob | undefined {
  return jobs.get(id);
}

export function exportJobs(): ExportJob[] {
  return [...jobs.values()].sort((a, b) => (a.started_at < b.started_at ? 1 : -1)).slice(0, 10);
}

/** conversations.json, or its numbered parts, wherever they are in the archive. */
const CONVERSATIONS_RE = /(^|\/)conversations(-\d+)?\.json$/i;

/** A name safe to show and log: credentials redacted, no control characters, short. */
export function safeName(name: string): string {
  return redactSecrets(name).text.replace(/[\u0000-\u001f\u007f]/g, '?').slice(0, 120);
}

/**
 * Imports a ChatGPT data export already saved to `file` (a ZIP, or conversations.json itself) in
 * the background; returns the job to poll. The file is deleted when the import ends.
 */
export function startExportImport(db: DB, config: Pick<Config, 'artifactsDir'>, file: string, displayName: string): ExportJob {
  const job: ExportJob = {
    id: newId('imp'),
    state: 'running',
    started_at: nowIso(),
    finished_at: null,
    file: safeName(displayName),
    conversations: 0,
    created: 0,
    updated: 0,
    unchanged: 0,
    skipped: 0,
    failed: 0,
    redactions: 0,
    error: null,
  };
  jobs.set(job.id, job);
  // The uploaded file is removed before the job reports how it ended: once it says done, nothing of
  // the upload is left on disk.
  void (async () => {
    let failure: unknown = null;
    try {
      await runExportImport(db, config, file, job);
    } catch (err) {
      failure = err ?? new Error('failed');
    }
    await fs.promises.rm(file, { force: true }).catch(() => {});
    job.finished_at = nowIso();
    if (failure === null) job.state = 'done';
    else {
      job.state = 'failed';
      // Only messages written for the owner are shown (they hold no file content); anything else is
      // logged redacted and reported generically.
      const known = failure instanceof ExportError || failure instanceof ZipError;
      job.error = known ? redactSecrets((failure as Error).message).text.slice(0, 300) : 'The import stopped on an unexpected error; see the server log.';
      if (!known) console.error(JSON.stringify({ level: 'error', msg: 'chatgpt export import failed', error: safeErrorText(failure) }));
    }
    // The record of it can fail too (the database busy past its timeout, a full disk): logged, never left to end the
    // process as an unhandled rejection (QC349-5).
    try {
      audit(db, { actor: 'owner', action: 'upload.chatgpt_export', target: job.id, outcome: job.state === 'done' ? 'ok' : 'error', detail: { conversations: job.conversations, created: job.created, updated: job.updated, unchanged: job.unchanged, skipped: job.skipped, failed: job.failed } });
    } catch (err) {
      console.error(JSON.stringify({ level: 'error', msg: 'chatgpt export import: could not record its audit entry', error: safeErrorText(err) }));
    }
  })().catch((err: unknown) => {
    // Anything else past the import itself: logged only (no database write that could fail the same way).
    job.state = 'failed';
    job.finished_at ??= nowIso();
    console.error(JSON.stringify({ level: 'error', msg: 'chatgpt export import: unexpected failure', error: safeErrorText(err) }));
  });
  return job;
}

/** What one import may process in all, across every part of the export. */
interface Budget {
  bytes: number;
  conversations: number;
}

async function runExportImport(db: DB, config: Pick<Config, 'artifactsDir'>, file: string, job: ExportJob): Promise<void> {
  const head = Buffer.alloc(4);
  const fd = await fs.promises.open(file, 'r');
  try {
    await fd.read(head, 0, 4, 0);
  } finally {
    await fd.close();
  }
  const budget: Budget = { bytes: UPLOAD_LIMITS.conversationsBytes, conversations: UPLOAD_LIMITS.conversations };
  if (looksLikeZip(head)) {
    const zip = await openZipFile(file);
    try {
      // Each part once (two directory entries can point at the same data).
      const seen = new Set<number>();
      const parts = zip.entries
        .filter((e) => CONVERSATIONS_RE.test(e.name) && !seen.has(e.localOffset) && seen.add(e.localOffset))
        .sort((a, b) => a.name.localeCompare(b.name));
      if (parts.length === 0) throw new ExportError('This ZIP has no conversations.json. Upload the export ChatGPT emailed you (Settings › Data controls › Export data).');
      if (parts.length > UPLOAD_LIMITS.parts) throw new ExportError(`This ZIP has ${parts.length} conversation files; an export has a few at most.`);
      // The parts' recorded sizes together within the budget, before anything is expanded: the
      // reader stops any entry that grows past its recorded size, so this bounds both passes.
      const declared = parts.reduce((n, e) => n + e.size, 0);
      if (declared > budget.bytes) throw new ExportError('The export is larger than TensorBank imports at once.');
      // Checked whole first (size and checksum), so a damaged export changes nothing.
      let verifyLeft = budget.bytes;
      for (const e of parts) verifyLeft -= await drain(await zip.open(e, verifyLeft));
      for (const e of parts) {
        const used = await importConversations(db, config, await zip.open(e, budget.bytes), job, budget);
        budget.bytes -= used;
      }
    } finally {
      await zip.close();
    }
  } else {
    await importConversations(db, config, fs.createReadStream(file), job, budget);
  }
}

/** Reads a stream to its end (verifying it, for a ZIP entry); returns the bytes read. */
async function drain(stream: NodeJS.ReadableStream): Promise<number> {
  let n = 0;
  for await (const chunk of stream) n += (chunk as Buffer).length;
  return n;
}

/** Imports the conversations in one stream; returns the bytes it read. */
async function importConversations(db: DB, config: Pick<Config, 'artifactsDir'>, stream: NodeJS.ReadableStream, job: ExportJob, budget: Budget): Promise<number> {
  let bytes = 0;
  const counted = (async function* () {
    for await (const chunk of stream) {
      bytes += (chunk as Buffer).length;
      if (bytes > budget.bytes) throw new ExportError('The export is larger than TensorBank imports at once.');
      yield chunk as Buffer;
    }
  })();
  let batch: { c: ExportConversation; raw: string }[] = [];
  const flush = () => {
    const items = batch;
    batch = [];
    db.transaction(() => {
      for (const it of items) storeConversation(db, config, it.c, it.raw, job);
    }).immediate();
  };
  try {
    for await (const { value: item, raw } of jsonArrayEntries(Readable.from(counted))) {
      job.conversations++;
      if (--budget.conversations < 0) throw new ExportError(`The export has more than ${UPLOAD_LIMITS.conversations} conversations.`);
      if (!item || typeof item !== 'object') {
        job.skipped++;
        continue;
      }
      batch.push({ c: item as ExportConversation, raw });
      if (batch.length >= UPLOAD_LIMITS.batch) {
        flush();
        await new Promise((r) => setImmediate(r)); // let the server answer requests between batches
      }
    }
    if (batch.length) flush();
  } finally {
    // Stops reading (and closes the file) whatever happened.
    (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
  }
  return bytes;
}
function storeConversation(db: DB, config: Pick<Config, 'artifactsDir'>, c: ExportConversation, raw: string, job: ExportJob): void {
  const claude = isClaudeConversation(c);
  const source = claude ? CLAUDE_EXPORT_SOURCE : EXPORT_SOURCE;
  let r;
  try {
    r = claude ? renderClaudeConversation(c) : renderConversation(c);
  } catch {
    job.failed++;
    return;
  }
  if (!r) {
    job.skipped++; // nothing said
    return;
  }
  if (isTombstone(db, source, r.id)) {
    job.unchanged++; // deleted by the owner: not imported again
    return;
  }
  // Each source's rule (Sources): off or paused, or under its smallest kept size, isn't stored.
  if (!admitItem(sourceRule(db, source), { project: null, chars: r.body.length }).ok) {
    job.skipped++;
    return;
  }
  if (findSecrets(r.id).length || r.id.length > 200) {
    job.failed++;
    return;
  }
  let stored: string | null = null;
  try {
    // The conversation as exported (its own text, numbers and all), redacted value by value, is its original.
    const original = redactOriginal(Buffer.from(raw, 'utf8'), 'application/json');
    const art = storeArtifact(db, config.artifactsDir, original.bytes, { mime: 'application/json', filename: `${claude ? 'claude' : 'chatgpt'}-${r.id}.json` });
    stored = art.sha256;
    const out = ingestSourceItem(db, {
      source,
      sourceRef: r.id,
      type: 'conversation',
      title: r.title,
      bodyMd: r.body,
      originalSha256: art.sha256,
      tags: [source, ...(r.overflow ? [LINEAGE_INCOMPLETE_TAG] : [])],
      sourceCreatedAt: r.created,
      sourceModifiedAt: r.updated,
    });
    // Everything the whole conversation names, from its original, in the same transaction (lifts the
    // restriction an overflowing reference list set).
    // Scanned as exported, not as redacted (redaction can drop a whole unit; record ids are never secrets).
    citeFromOriginalText(db, out.recordId, art.sha256, raw, { current: !(out.status === 'unchanged' && out.stale) });
    job.redactions += r.redactions + original.count;
    if (out.status === 'created') job.created++;
    else if (out.status === 'unchanged') job.unchanged++;
    else job.updated++;
  } catch {
    job.failed++;
  } finally {
    // An original stored for a version not kept (an older export, unchanged, a failure) goes again, unless a record
    // or revision uses it.
    if (stored) dropUnusedArtifact(db, stored);
  }
}

import type { DB } from '../db/db.js';
import { findSecrets, redactSecrets } from '../secrets.js';
import { nowIso } from '../util.js';
import { toIndexText } from './index-text.js';

/** The index copy's title, headings and body columns of a text, as indexRecord stores them (and as-of matching reads them). */
export function indexColumns(title: string, bodyMd: string): { title: string; headings: string; body: string } {
  const raw = toIndexText(title, bodyMd);
  const clean = (s: string) => (findSecrets(s).length ? redactSecrets(s).text : s);
  return { title: clean(raw.title), headings: clean(raw.headings), body: clean(raw.body) };
}

/** (Re)builds the plain-text index copy of one record. Call inside the transaction that changed it. */
export function indexRecord(db: DB, recordId: string): void {
  const r = db.prepare('SELECT title, body_md, body_sha256, lifecycle_state FROM records WHERE id = ?').get(recordId) as
    | { title: string; body_md: string; body_sha256: string; lifecycle_state: string }
    | undefined;
  // Being deleted: out of the index at the request, not at the purge (which may fail and be retried).
  if (!r || r.lifecycle_state === 'deleted' || r.lifecycle_state === 'deletion_pending') {
    db.prepare('DELETE FROM search_docs WHERE record_id = ?').run(recordId);
    return;
  }
  const tags = (db.prepare('SELECT tag FROM record_tags WHERE record_id = ? ORDER BY tag').all(recordId) as { tag: string }[]).map((t) => t.tag);
  // The index copy is checked as stored: stripping markup can join a credential the record's text
  // splits (ghp_abc**def**…), so anything found is redacted in the copy.
  const text = indexColumns(r.title, r.body_md);
  const existing = db.prepare('SELECT doc_no, indexed_at FROM search_docs WHERE record_id = ?').get(recordId) as { doc_no: number; indexed_at: string } | undefined;
  let docNo: number;
  if (existing) {
    docNo = existing.doc_no;
    db.prepare('DELETE FROM search_fts WHERE rowid = ?').run(docNo);
    // Never the same stamp twice (two re-indexings in one millisecond): the vectors know they are out of date by the
    // stamp differing from the one they were built from (vectors/store.ts, QC357-2).
    // (Past the previous one, even if the clock went back: any change of stamp is what the vectors look for.)
    let at = nowIso();
    if (at <= existing.indexed_at) at = new Date(Date.parse(existing.indexed_at) + 1).toISOString();
    db.prepare('UPDATE search_docs SET indexed_sha256 = ?, indexed_at = ? WHERE doc_no = ?').run(r.body_sha256, at, docNo);
  } else {
    docNo = Number(
      db.prepare('INSERT INTO search_docs (record_id, indexed_sha256, indexed_at) VALUES (?, ?, ?)').run(recordId, r.body_sha256, nowIso()).lastInsertRowid,
    );
  }
  db.prepare('INSERT INTO search_fts (rowid, title, headings, tags, body) VALUES (?, ?, ?, ?, ?)').run(docNo, text.title, text.headings, tags.join(' '), text.body);
  db.prepare("UPDATE records SET processing_state = 'ready' WHERE id = ? AND processing_state <> 'ready'").run(recordId);
}

/**
 * Merges the keyword index's segments, which drops the words of rows deleted from it (FTS5 keeps them in its segments
 * until they merge). Its 'secure-delete' option, which removed them at once, damaged the index when one row was
 * replaced twice in a transaction (migration 159), so deleting callers drop them with this instead.
 */
export function dropDeletedWords(db: DB): void {
  db.exec("INSERT INTO search_fts (search_fts) VALUES ('optimize')");
}

/** Rebuilds the whole index from the canonical bodies (layer 2). */
export function reindexAll(db: DB): number {
  // The record list is read inside the same write transaction (immediate: the write lock is taken
  // first), so a record committed by another process can't fall between the list and the rebuild.
  return db
    .transaction(() => {
      const ids = (db.prepare('SELECT id FROM records').all() as { id: string }[]).map((r) => r.id);
      // Each record's stamp moves past the one it had, as a single re-index's does (QC358-3): vectors built from the old
      // one are then out of date however the clock moved.
      const before = new Map((db.prepare('SELECT record_id, indexed_at FROM search_docs').all() as { record_id: string; indexed_at: string }[]).map((d) => [d.record_id, d.indexed_at]));
      db.exec('DELETE FROM search_docs');
      db.exec('DELETE FROM search_fts');
      const past = db.prepare('UPDATE search_docs SET indexed_at = ? WHERE record_id = ? AND indexed_at <= ?');
      for (const id of ids) {
        indexRecord(db, id);
        const old = before.get(id);
        if (old) past.run(new Date(Date.parse(old) + 1).toISOString(), id, old);
      }
      db.exec("INSERT INTO search_fts (search_fts) VALUES ('optimize')");
      return ids.length;
    })
    .immediate();
}

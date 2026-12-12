import type { DB } from '../db/db.js';
import { toEmbedText } from '../search/index-text.js';
import { sha256hex } from '../util.js';

// Vector index storage. Each record's embed text (layer 3, headings in place) is split into
// overlapping chunks; each chunk's vector lives in the sqlite-vec table vec_chunks, keyed by the
// chunk_no of its row in vector_chunks. Deleting chunk rows (directly or by cascade from the
// record) deletes their vectors through a trigger.

export const CHUNK = { size: 1600, overlap: 200, maxPerRecord: 96 };
/** Bump when chunking changes, so every record's vectors are rebuilt once. */
export const CHUNKING_VERSION = 2;

/** The label stored with vectors: model plus chunking version. */
export function indexLabel(model: string): string {
  return `${model}#c${CHUNKING_VERSION}`;
}

export interface Chunk {
  start: number;
  end: number;
}

/**
 * Splits text into overlapping chunks, preferring paragraph, sentence, then word boundaries. Very
 * long records (e.g. long conversations) keep at most maxPerRecord chunks, spread evenly from
 * start to end so every part of the record can still be found by meaning.
 */
export function chunkText(text: string): Chunk[] {
  const all = splitChunks(text);
  if (all.length <= CHUNK.maxPerRecord) return all;
  const step = (all.length - 1) / (CHUNK.maxPerRecord - 1);
  return Array.from({ length: CHUNK.maxPerRecord }, (_, i) => all[Math.round(i * step)]!);
}

function splitChunks(text: string): Chunk[] {
  const len = text.length;
  if (len === 0) return [];
  if (len <= CHUNK.size) return [{ start: 0, end: len }];
  const out: Chunk[] = [];
  let start = 0;
  while (start < len) {
    let end = Math.min(len, start + CHUNK.size);
    if (end < len) {
      const window = text.slice(start + Math.floor(CHUNK.size * 0.6), end);
      const cut = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('. '), window.lastIndexOf('\n'));
      const at = cut >= 0 ? cut : window.lastIndexOf(' ');
      if (at >= 0) end = start + Math.floor(CHUNK.size * 0.6) + at + 1;
    }
    out.push({ start, end });
    if (end >= len) break;
    start = Math.max(end - CHUNK.overlap, start + 1);
  }
  return out;
}

/** Creates vec_chunks for the model's width; a different width (model change) clears the index. */
export function ensureVecTable(db: DB, dims: number): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'vec_chunks'").get() as { sql: string } | undefined;
  const existing = row ? Number(/float\[(\d+)\]/.exec(row.sql)?.[1]) : null;
  if (existing === dims) return;
  db.transaction(() => {
    db.exec('DROP TRIGGER IF EXISTS vector_chunks_delete');
    db.exec('DROP TABLE IF EXISTS vec_chunks');
    db.exec('DELETE FROM vector_chunks');
    db.exec('DELETE FROM vector_state');
    db.exec(`CREATE VIRTUAL TABLE vec_chunks USING vec0(embedding float[${dims}] distance_metric=cosine)`);
    db.exec('CREATE TRIGGER vector_chunks_delete AFTER DELETE ON vector_chunks BEGIN DELETE FROM vec_chunks WHERE rowid = old.chunk_no; END');
  })();
}

/**
 * Drops vectors built by another model or chunking (label). They can't be compared with the current
 * model's, and left in place they would take KNN candidate slots before the label filter runs.
 * Their records become pending and are re-embedded in the background.
 */
export function dropOtherLabels(db: DB, label: string): number {
  return db.transaction(() => {
    // Every record not fully built with this label loses its state too, so it is rebuilt: a record
    // whose state still names this label (e.g. after switching models and back) may have had its
    // chunks dropped by an earlier switch.
    const stale = db.prepare(
      `DELETE FROM vector_state WHERE model <> @label
         OR record_id IN (SELECT record_id FROM vector_chunks WHERE model <> @label)
         OR (chunks > 0 AND NOT EXISTS (SELECT 1 FROM vector_chunks c WHERE c.record_id = vector_state.record_id))`,
    );
    stale.run({ label });
    return db.prepare('DELETE FROM vector_chunks WHERE model <> ?').run(label).changes; // the trigger removes the vectors
  })();
}

export function hasVecTable(db: DB): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'vec_chunks'").get();
}

export interface PendingRecord {
  record_id: string;
  title: string;
  body_md: string;
  /** search_docs.indexed_at at the time we read it. */
  source_indexed_at: string;
  state_sha: string | null;
}

/**
 * Records whose layer 3 changed since their vectors were built, or that were built with another model. A record's vectors
 * keep the search_docs.indexed_at they were built from, so any other value (later, or earlier after a clock correction)
 * means the text changed since (QC357-2).
 */
export function pendingRecords(db: DB, model: string, limit: number): PendingRecord[] {
  return db
    .prepare(
      `SELECT d.record_id, r.title, r.body_md, d.indexed_at AS source_indexed_at, v.indexed_sha256 AS state_sha
       FROM search_docs d JOIN records r ON r.id = d.record_id LEFT JOIN vector_state v ON v.record_id = d.record_id
       WHERE r.lifecycle_state NOT IN ('deleted', 'deletion_pending') AND (v.record_id IS NULL OR v.model <> ? OR v.indexed_at <> d.indexed_at)
       ORDER BY r.pinned DESC, r.updated_at DESC LIMIT ?`,
    )
    .all(model, limit) as PendingRecord[];
}

export function pendingCount(db: DB, model: string): number {
  return (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM search_docs d JOIN records r ON r.id = d.record_id LEFT JOIN vector_state v ON v.record_id = d.record_id
         WHERE r.lifecycle_state NOT IN ('deleted', 'deletion_pending') AND (v.record_id IS NULL OR v.model <> ? OR v.indexed_at <> d.indexed_at)`,
      )
      .get(model) as { n: number }
  ).n;
}

export function embedTextOf(p: Pick<PendingRecord, 'title' | 'body_md'>): string {
  return toEmbedText(p.title, p.body_md);
}

/** Identifies what a record's vectors were built from: model and chunking (the label) and the text. */
export function vectorKey(label: string, text: string): string {
  return sha256hex(`${label}\n${text}`);
}

/** The text is unchanged (e.g. only tags changed): just mark it current. */
export function touchVectors(db: DB, recordId: string, indexedAt: string): void {
  db.prepare('UPDATE vector_state SET indexed_at = ? WHERE record_id = ?').run(indexedAt, recordId);
}

/**
 * Stores a record's vectors, unless it changed while they were being made: deleted (or being deleted), or its text
 * edited (the next tick embeds the new text). Returns whether they were stored (only then are neighbours refreshed).
 */
export function writeVectors(db: DB, recordId: string, model: string, text: string, chunks: Chunk[], vectors: Float32Array[], indexedAt: string): boolean {
  if (chunks.length !== vectors.length) throw new Error('chunk/vector count mismatch');
  return db.transaction(() => {
    const now = db.prepare('SELECT title, body_md, lifecycle_state FROM records WHERE id = ?').get(recordId) as { title: string; body_md: string; lifecycle_state: string } | undefined;
    if (!now || now.lifecycle_state === 'deleted' || now.lifecycle_state === 'deletion_pending' || embedTextOf(now) !== text) return false;
    db.prepare('DELETE FROM vector_chunks WHERE record_id = ?').run(recordId);
    const insChunk = db.prepare('INSERT INTO vector_chunks (record_id, seq, start_char, end_char, model) VALUES (?, ?, ?, ?, ?)');
    const insVec = db.prepare('INSERT INTO vec_chunks (rowid, embedding) VALUES (?, ?)');
    chunks.forEach((c, i) => {
      const chunkNo = insChunk.run(recordId, i, c.start, c.end, model).lastInsertRowid;
      insVec.run(BigInt(chunkNo), vectors[i]!);
    });
    db.prepare(
      `INSERT INTO vector_state (record_id, indexed_sha256, model, chunks, indexed_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(record_id) DO UPDATE SET indexed_sha256 = excluded.indexed_sha256, model = excluded.model, chunks = excluded.chunks, indexed_at = excluded.indexed_at`,
    ).run(recordId, vectorKey(model, text), model, chunks.length, indexedAt);
    return true;
  })();
}

export interface VectorHit {
  record_id: string;
  /** Cosine similarity of the best-matching chunk. */
  sim: number;
  start: number;
  end: number;
}

/**
 * Nearest chunks to the query, reduced to the best chunk per record, most similar first. With
 * `label`, only vectors built by that model and chunking count: while a re-index is under way,
 * vectors from another model are not comparable with the query.
 */
export function nearestRecords(db: DB, query: Float32Array, opts: { k?: number; minSim?: number; excludeRecord?: string; label?: string } = {}): VectorHit[] {
  if (!hasVecTable(db)) return [];
  const k = opts.k ?? 200;
  // The KNN result itself, before the model-label filter: saturation is judged on it.
  const knn = db
    .prepare(
      `WITH knn AS (SELECT rowid, distance FROM vec_chunks WHERE embedding MATCH @q AND k = @k)
       SELECT c.record_id, knn.distance, c.start_char, c.end_char, c.model FROM knn LEFT JOIN vector_chunks c ON c.chunk_no = knn.rowid
       ORDER BY knn.distance`,
    )
    .all({ q: query, k }) as { record_id: string | null; distance: number; start_char: number; end_char: number; model: string | null }[];
  type Row = { record_id: string; distance: number; start_char: number; end_char: number };
  let rows: Row[] = knn.filter((r): r is Row & { model: string } => r.record_id !== null && (!opts.label || r.model === opts.label));
  // KNN is capped at k chunks before any filter (model label, project, lifecycle, bot policy) runs,
  // so chunks that are later filtered out could take every slot. If even the k-th chunk is still
  // above the similarity threshold, the cap may have hidden matches: take every chunk above the
  // threshold instead (exact, by a scan), and let the filters choose among them.
  const minSim = opts.minSim ?? 0;
  const last = knn.at(-1);
  if (knn.length >= k && last && 1 - last.distance >= minSim) {
    rows = db
      .prepare(
        `SELECT c.record_id, vec_distance_cosine(v.embedding, @q) AS distance, c.start_char, c.end_char
         FROM vec_chunks v JOIN vector_chunks c ON c.chunk_no = v.rowid
         WHERE (@label IS NULL OR c.model = @label) AND vec_distance_cosine(v.embedding, @q) <= @maxDistance
         ORDER BY distance`,
      )
      .all({ q: query, label: opts.label ?? null, maxDistance: 1 - minSim }) as Row[];
  }
  const best = new Map<string, VectorHit>();
  for (const r of rows) {
    const sim = 1 - r.distance;
    if (sim < (opts.minSim ?? 0) || r.record_id === opts.excludeRecord) continue;
    if (!best.has(r.record_id)) best.set(r.record_id, { record_id: r.record_id, sim, start: r.start_char, end: r.end_char });
  }
  return [...best.values()];
}

/**
 * Recomputes a record's nearest records by meaning from the mean of its chunk vectors. Stored
 * for the graph; asymmetric (each record keeps its own list), drawn as undirected edges.
 */
export function refreshNeighbors(db: DB, recordId: string, opts: { k?: number; minSim?: number; label?: string } = {}): number {
  return db.transaction(() => refreshNeighborsTx(db, recordId, opts))();
}

function refreshNeighborsTx(db: DB, recordId: string, opts: { k?: number; minSim?: number; label?: string }): number {
  const blobs = db
    .prepare('SELECT v.embedding FROM vector_chunks c JOIN vec_chunks v ON v.rowid = c.chunk_no WHERE c.record_id = @id AND (@label IS NULL OR c.model = @label)')
    .all({ id: recordId, label: opts.label ?? null }) as { embedding: Buffer }[];
  // Its meaning changed: links in both directions are recomputed, so no stale similarity survives.
  db.prepare('DELETE FROM record_neighbors WHERE record_id = ? OR neighbor_id = ?').run(recordId, recordId);
  if (blobs.length === 0) return 0;
  const dims = blobs[0]!.embedding.byteLength / 4;
  const mean = new Float32Array(dims);
  for (const b of blobs) {
    const v = new Float32Array(b.embedding.buffer, b.embedding.byteOffset, dims);
    for (let i = 0; i < dims; i++) mean[i]! += v[i]!;
  }
  const norm = Math.hypot(...mean) || 1;
  for (let i = 0; i < dims; i++) mean[i]! /= norm;
  // The record's own chunks are skipped before choosing, with sqlite-vec's full candidate budget, so
  // a long record can't fill every slot with itself.
  const hits = nearestRecords(db, mean, { k: 4096, minSim: opts.minSim ?? 0.62, excludeRecord: recordId, label: opts.label }).slice(0, opts.k ?? 6);
  const k = opts.k ?? 6;
  const ins = db.prepare('INSERT OR REPLACE INTO record_neighbors (record_id, neighbor_id, sim) VALUES (?, ?, ?)');
  // Each neighbour also learns about this record (records indexed earlier couldn't see it), and
  // keeps only its own k closest.
  const trim = db.prepare(
    'DELETE FROM record_neighbors WHERE record_id = @id AND neighbor_id NOT IN (SELECT neighbor_id FROM record_neighbors WHERE record_id = @id ORDER BY sim DESC LIMIT @k)',
  );
  for (const h of hits) {
    ins.run(recordId, h.record_id, h.sim);
    ins.run(h.record_id, recordId, h.sim);
    trim.run({ id: h.record_id, k });
  }
  return hits.length;
}

export function vectorStats(db: DB): { records: number; chunks: number } {
  return db.prepare('SELECT (SELECT COUNT(*) FROM vector_state) AS records, (SELECT COUNT(*) FROM vector_chunks) AS chunks').get() as {
    records: number;
    chunks: number;
  };
}

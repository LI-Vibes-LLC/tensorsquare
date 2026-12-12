import type { Config } from '../config.js';
import type { DB } from '../db/db.js';
import { safeErrorText } from '../secrets.js';
import type { Embedder } from './embedder.js';
import {
  chunkText,
  dropOtherLabels,
  embedTextOf,
  ensureVecTable,
  indexLabel,
  nearestRecords,
  pendingCount,
  pendingRecords,
  refreshNeighbors,
  touchVectors,
  vectorKey,
  vectorStats,
  writeVectors,
  type VectorHit,
} from './store.js';

export type VectorState = 'off' | 'loading' | 'ready' | 'error';

const BATCH = 4;
const RECORDS_PER_TICK = 24;
const TICK_MS = 20_000;
/** sqlite-vec's upper limit on k for a KNN query. */
const MAX_KNN = 4096;

/**
 * Owns the embedder and keeps vectors in step with layer 3 in the background. Search asks it for
 * semantic neighbours; while it is loading or off, search is keyword-only.
 */
export class VectorIndex {
  state: VectorState = 'off';
  error: string | null = null;
  /** Why the most recent tick stopped early, if it did. */
  lastTickError: string | null = null;
  private embedder: Embedder | null = null;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private soon: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: DB,
    private readonly config: Pick<Config, 'vectorMinSim'>,
  ) {}

  /** Uses an already-loaded embedder (tests, CLI) or the loader's result. */
  async start(load: () => Promise<Embedder>, opts: { background?: boolean } = {}): Promise<void> {
    this.state = 'loading';
    try {
      this.embedder = await load();
      ensureVecTable(this.db, this.embedder.dims);
      dropOtherLabels(this.db, indexLabel(this.embedder.model));
      this.state = 'ready';
    } catch (err) {
      this.state = 'error';
      this.error = safeErrorText(err);
      console.error(JSON.stringify({ level: 'error', msg: 'vector index unavailable; search is keyword-only', error: this.error }));
      return;
    }
    if (opts.background !== false) {
      this.timer = setInterval(() => void this.tick(), TICK_MS);
      this.timer.unref();
      void this.tick();
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.soon) clearTimeout(this.soon);
  }

  get model(): string | null {
    return this.embedder?.model ?? null;
  }

  /** The loaded model, for the search evaluation (search/eval.ts), which uses its own database. */
  embedderForEval(): Embedder | null {
    return this.state === 'ready' ? this.embedder : null;
  }

  /** Index soon (after a write), without waiting for the next tick. */
  nudge(): void {
    if (this.state !== 'ready' || this.soon) return;
    this.soon = setTimeout(() => {
      this.soon = null;
      void this.tick();
    }, 1500);
    this.soon.unref();
  }

  /**
   * Embeds pending records. Returns how many were brought up to date. A failure is logged and
   * kept in lastTickError (the background loop just tries again; vectors:build stops on it).
   */
  async tick(maxRecords = RECORDS_PER_TICK): Promise<number> {
    if (this.state !== 'ready' || !this.embedder || this.busy) return 0;
    this.busy = true;
    this.lastTickError = null;
    let done = 0;
    try {
      const e = this.embedder;
      const label = indexLabel(e.model);
      for (const p of pendingRecords(this.db, label, maxRecords)) {
        const text = embedTextOf(p);
        // Same text, model and chunking (e.g. only tags changed): nothing to embed.
        if (p.state_sha === vectorKey(label, text)) {
          touchVectors(this.db, p.record_id, p.source_indexed_at);
          done++;
          continue;
        }
        const chunks = chunkText(text);
        const vectors: Float32Array[] = [];
        for (let i = 0; i < chunks.length; i += BATCH) {
          vectors.push(...(await e.embedDocuments(chunks.slice(i, i + BATCH).map((c) => text.slice(c.start, c.end)))));
        }
        // Vectors and graph neighbours commit together: if the neighbours fail (e.g. the database
        // is busy), the record stays pending and the next tick redoes both.
        this.db.transaction(() => {
          if (writeVectors(this.db, p.record_id, label, text, chunks, vectors, p.source_indexed_at)) refreshNeighbors(this.db, p.record_id, { label });
        })();
        done++;
      }
    } catch (err) {
      this.lastTickError = safeErrorText(err);
      console.error(JSON.stringify({ level: 'error', msg: 'vector indexing failed', error: this.lastTickError }));
    } finally {
      this.busy = false;
    }
    return done;
  }

  /**
   * Records whose meaning is close to the query. Empty when the index isn't ready. Filters (project,
   * source, bot policy) apply afterwards, so take sqlite-vec's maximum candidate count: a narrow
   * filter must not find every slot taken by records it then removes.
   */
  async nearest(query: string, k = MAX_KNN): Promise<VectorHit[]> {
    if (this.state !== 'ready' || !this.embedder || !query.trim()) return [];
    const q = await this.embedder.embedQuery(query.slice(0, 2000)).catch(() => null); // TensorSquare fork (docs/fork-ledger.md)
    if (!q) return []; // TensorSquare fork (docs/fork-ledger.md)
    return nearestRecords(this.db, q, { k, minSim: this.config.vectorMinSim, label: indexLabel(this.embedder.model) });
  }

  /**
   * nearest in two steps, for a caller that must read the index in the same transaction as other reads: the query's
   * embedding (slow, asynchronous) now, and the lookup (synchronous) later, with nearestTo. Null when the index isn't ready.
   */
  async queryVector(query: string): Promise<{ vector: Float32Array; label: string } | null> {
    if (this.state !== 'ready' || !this.embedder || !query.trim()) return null;
    const vector = await this.embedder.embedQuery(query.slice(0, 2000)).catch(() => null); // TensorSquare fork (docs/fork-ledger.md)
    if (!vector) return null; // TensorSquare fork (docs/fork-ledger.md)
    return { vector, label: indexLabel(this.embedder.model) };
  }

  /** The records whose meaning is closest to an embedding from queryVector, as nearest finds them (synchronous). */
  nearestTo(q: { vector: Float32Array; label: string } | null, k = MAX_KNN): VectorHit[] {
    if (!q || this.state !== 'ready') return [];
    return nearestRecords(this.db, q.vector, { k, minSim: this.config.vectorMinSim, label: q.label });
  }

  status(): { state: VectorState; model: string | null; error: string | null; records: number; chunks: number; pending: number } {
    const stats = vectorStats(this.db);
    return { state: this.state, model: this.model, error: this.error, ...stats, pending: this.embedder ? pendingCount(this.db, indexLabel(this.embedder.model)) : 0 };
  }
}

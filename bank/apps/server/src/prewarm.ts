import fs from 'node:fs';
import { Worker } from 'node:worker_threads';
import { MEMO_LIMITS, pinMemo, unpinMemo } from './textmemo.js';

// A batch holding large texts (a long conversation, its original) is checked first on a worker thread
// (prewarm-worker.ts): redaction and the other text checks take seconds for a text of a million characters, and the
// thread that stores the batch also serves MCP, OAuth and the admin GUI. The worker's results are kept by each text's
// hash (textmemo.ts), so the real ingest, run after, finds them instead of computing them: the same functions on the
// same texts, so the same answers. A large batch the worker couldn't check (it failed, took too long, or was full) is
// not stored now: the device is answered 503 and its collector sends it again later (device-app.ts), so a long check
// never runs on the serving thread. The worker writes nothing anywhere.

export const PREWARM_LIMITS = {
  /**
   * A batch is waited for at most this long; then the worker (and whatever it holds) is ended and the batch is sent
   * again later. Within the device's own wait for an answer (collectors/claudecode/device.go: ten minutes).
   */
  timeoutMs: 8 * 60_000,
  /** Batches with the worker at once (being checked or waiting); more are refused for now (failed: sent again later). */
  maxJobs: 2,
  /** Characters of batches with the worker at once, at most. */
  maxChars: 128 * 1024 * 1024,
};

let worker: Worker | null = null;
let seq = 0;
let chars = 0;
const waiting = new Map<number, { done: (entries: [string, unknown, number][] | null) => void; size: number }>();

function settleAll(): void {
  for (const w of waiting.values()) w.done(null);
  waiting.clear();
  chars = 0;
}

function ensureWorker(): Worker {
  if (worker) return worker;
  const w = new Worker(new URL('./prewarm-worker.js', import.meta.url));
  w.unref();
  w.on('message', (m: { id: number; entries: [string, unknown, number][]; failed?: boolean }) => {
    const job = waiting.get(m.id);
    if (!job) return;
    waiting.delete(m.id);
    chars -= job.size;
    // A check stopped short is a failed batch (not stored now), never a partial one.
    job.done(m.failed ? null : m.entries);
  });
  // A worker that fails or ends is replaced at the next batch; whatever waited is failed (sent again later).
  const gone = () => {
    if (worker === w) {
      worker = null;
      settleAll();
    }
  };
  w.on('error', gone);
  w.on('exit', gone);
  worker = w;
  return w;
}

/** Ends the worker and everything it holds or has queued (a batch that took too long; shutdown). */
async function endWorker(): Promise<void> {
  const w = worker;
  worker = null;
  settleAll();
  if (w) await w.terminate().catch(() => undefined);
}

/**
 * What checking a batch came to: none needed (nothing large; the ingest's own checks are quick), ready (its results
 * held until release() is called, after the batch is stored: none is evicted before it is used), or failed (the worker
 * timed out, failed or had no room: the batch is not stored now, so its costly checks never run on the thread serving
 * everyone; the device sends it again).
 */
export type Prewarmed = { outcome: 'none' | 'ready' | 'failed'; release: () => void };

const NOTHING = () => undefined;

/** Checks a batch's large texts on the worker thread (see above). */
export async function prewarmIngest(ndjson: string, collector: string): Promise<Prewarmed> {
  // (A batch's size, not its items': many small items cost as much as one large one, and all are checked on the worker.)
  if (ndjson.length < MEMO_LIMITS.minChars || process.env.TB_PREWARM === '0') return { outcome: 'none', release: NOTHING };
  // Bounded: a client sending batch after batch can't make the worker hold more than this.
  if (waiting.size >= PREWARM_LIMITS.maxJobs || chars + ndjson.length > PREWARM_LIMITS.maxChars) return { outcome: 'failed', release: NOTHING };
  let w: Worker;
  try {
    w = ensureWorker();
  } catch {
    return { outcome: 'failed', release: NOTHING };
  }
  const id = ++seq;
  const entries = await new Promise<[string, unknown, number][] | null>((resolve) => {
    const timer = setTimeout(() => {
      // Too long: the worker is ended, so nothing of this batch stays queued or running.
      void endWorker();
    }, PREWARM_LIMITS.timeoutMs);
    timer.unref();
    chars += ndjson.length;
    waiting.set(id, {
      size: ndjson.length,
      done: (e) => {
        clearTimeout(timer);
        resolve(e);
      },
    });
    try {
      w.postMessage({ id, ndjson, collector });
    } catch {
      const job = waiting.get(id);
      waiting.delete(id);
      if (job) chars -= job.size;
      clearTimeout(timer);
      resolve(null);
    }
  });
  if (!entries) return { outcome: 'failed', release: NOTHING };
  const pin = pinMemo(entries);
  return { outcome: 'ready', release: () => unpinMemo(pin) };
}

/** Ends the worker (shutdown, tests). */
export async function stopPrewarm(): Promise<void> {
  await endWorker();
}

/**
 * Removes what an earlier version's worker left under the data directory (originals of a batch it was checking when
 * the service stopped: data/prewarm). The service alone owns that folder; called as it starts.
 */
export function sweepPrewarmScratch(dataDir: string): void {
  try {
    fs.rmSync(`${dataDir}/prewarm`, { recursive: true, force: true });
  } catch {
    // tried again at the next start
  }
}

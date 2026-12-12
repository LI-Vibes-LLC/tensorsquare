import { parentPort } from 'node:worker_threads';
import { openDb } from './db/db.js';
import { ingestBatch, redactOriginal } from './ingest.js';
import { RecordError } from './records.js';
import { callsUncitedTool, recordIdsIn, uncitedToolsIn } from './textrefs.js';
import { clearMemo, exportMemo, setRetainAll } from './textmemo.js';

// prewarm.ts's worker thread: a batch is ingested here first, into a database of its own in memory, so every costly
// check of its large texts (redaction, the index copy's check, references) runs off the thread serving everyone; their
// results go back to be found by the real ingest. Nothing is written anywhere: originals are checked here directly
// (redaction, the references their text names) and left out of the batch ingested here, so none is stored on disk.

interface Line {
  original_b64?: unknown;
  original_mime?: unknown;
  [k: string]: unknown;
}

parentPort?.on('message', (m: { id: number; ndjson: string; collector: string }) => {
  let entries: ReturnType<typeof exportMemo> = [];
  // Anything that stopped a check short (other than an original refused, which is kept as a result: ingest.ts
  // redactOriginal) makes the batch failed: what it didn't finish would otherwise run on the main thread.
  let failed = false;
  try {
    clearMemo();
    // Every result of this batch kept (sent whole, then cleared): none evicted before it goes back.
    setRetainAll(true);
    const lines = m.ndjson.split('\n').map((raw) => {
      if (!raw.trim()) return raw;
      try {
        const item = JSON.parse(raw) as Line;
        if (typeof item.original_b64 !== 'string') return raw;
        const bytes = Buffer.from(item.original_b64, 'base64');
        try {
          redactOriginal(bytes, typeof item.original_mime === 'string' ? item.original_mime : 'application/octet-stream');
        } catch (err) {
          // An original it can't read is refused (its refusal kept, so the real ingest refuses it from that); anything
          // else stopped the check short.
          if (!(err instanceof RecordError)) failed = true;
        }
        const text = bytes.toString('utf8');
        recordIdsIn(text);
        callsUncitedTool(text);
        uncitedToolsIn(text);
        const { original_b64: _b, ...rest } = item;
        return JSON.stringify(rest);
      } catch {
        return raw;
      }
    });
    const db = openDb(':memory:');
    try {
      ingestBatch(db, { artifactsDir: '/nonexistent-prewarm' }, lines.join('\n'), m.collector);
    } finally {
      db.close();
    }
  } catch {
    failed = true;
  }
  entries = failed ? [] : exportMemo();
  clearMemo();
  setRetainAll(false);
  parentPort!.postMessage({ id: m.id, entries, failed });
});

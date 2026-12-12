import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import { RecordError } from '../records.js';
import { checkWatches, createWatch, listWatches, markWatchSeen, removeWatch, WatchError } from '../watches.js';

// Watching screen: questions the owner keeps an eye on, what has turned up for each, and the latest
// answer ChatGPT wrote from it.

const Body = z.object({ question: z.string().max(300), project: z.string().max(80).nullable().optional() });

export function watchRoutes(r: Router, deps: AppDeps): void {
  const { db } = deps;

  // ?hits=N lists up to N hits per watch (at most 500; new ones first), so every new hit can be shown and marked seen.
  r.get('/watches', (req, res) => {
    const n = Number(req.query.hits);
    res.json({ watches: listWatches(db, undefined, Number.isInteger(n) && n > 0 ? { limit: Math.min(n, 500) } : {}) });
  });

  r.post('/watches', (req, res) => {
    const b = Body.parse(req.body);
    try {
      const w = createWatch(db, b);
      audit(db, { actor: 'owner', action: 'watch.create', target: w.id, outcome: 'ok', ip: req.ip ?? null });
      res.status(201).json(w);
    } catch (err) {
      if (err instanceof WatchError) throw new RecordError(err.message, 'invalid');
      throw err;
    }
  });

  r.delete('/watches/:id', (req, res) => {
    if (!removeWatch(db, String(req.params.id))) throw new RecordError('Not found', 'not_found');
    audit(db, { actor: 'owner', action: 'watch.remove', target: String(req.params.id), outcome: 'ok', ip: req.ip ?? null });
    res.json({ ok: true });
  });

  r.post('/watches/:id/seen', (req, res) => {
    // The hits the screen listed (by seq; others stay new); without a list, every hit so far.
    const seqs = (req.body as { seqs?: unknown } | undefined)?.seqs;
    markWatchSeen(db, String(req.params.id), Array.isArray(seqs) ? seqs.filter((n): n is number => typeof n === 'number' && Number.isInteger(n)).slice(0, 500) : undefined);
    res.json({ ok: true });
  });

  /** Looks now instead of at the next hour. */
  r.post('/watches/check', async (_req, res) => {
    const queued = await checkWatches(db, deps.vectors);
    res.json({ queued, watches: listWatches(db) });
  });
}
import express, { type Router } from 'express';
import * as z from 'zod';
import type { AppDeps } from '../deps.js';
import { exportJob, exportJobs, ingestUpload, startExportImport, UPLOAD_LIMITS } from '../uploads/index.js';
import { sourceRule } from '../sources.js';
import { discard, receiveToTemp } from './receive.js';

// Upload routes (admin GUI → Import). Files arrive as raw bytes (application/octet-stream), one
// request per file, with their name and options in the query string. Like the JSON-only rule for
// other mutations, a cross-origin page can't send these: a bearer header and this content type
// both need a CORS preflight, which the admin API never answers.

const FileQuery = z.object({
  name: z.string().min(1).max(200),
  path: z.string().max(500).optional(),
  project: z.string().max(80).optional(),
  tags: z.string().max(1000).optional(),
  confirmed: z.enum(['0', '1']).optional(),
});

const ExportQuery = z.object({ name: z.string().min(1).max(200) });

export function uploadRoutes(r: Router, deps: AppDeps): void {
  const { db, config } = deps;

  r.post('/uploads/file', express.raw({ type: 'application/octet-stream', limit: UPLOAD_LIMITS.fileBytes }), async (req, res) => {
    const q = FileQuery.parse(req.query);
    const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const out = await ingestUpload(db, config, bytes, {
      name: q.name,
      relPath: q.path ?? null,
      project: q.project ?? null,
      tags: (q.tags ?? '').split(',').map((t) => t.trim()).filter(Boolean),
      confirmed: q.confirmed === '1',
    });
    res.status(out.status === 'rejected' ? 422 : 200).json(out);
  });

  // A data export can be gigabytes: streamed to a private temporary file (never held in memory),
  // then imported in the background.
  r.post('/uploads/chatgpt-export', async (req, res) => {
    const q = ExportQuery.parse(req.query);
    if (!req.is('application/octet-stream')) return res.status(415).json({ error: 'octet_stream_required' });
    // Each conversation is checked against its own source's rule (ChatGPT or Claude.ai) as it is imported.
    if (sourceRule(db, 'chatgpt-export').mode !== 'collect' && sourceRule(db, 'claude-export').mode !== 'collect') {
      return res.status(409).json({ error: 'source_off', message: 'ChatGPT and Claude.ai export uploads are paused or turned off in Sources.' });
    }
    const got = await receiveToTemp(req, { maxBytes: UPLOAD_LIMITS.exportBytes, prefix: 'tb-export-', tooLarge: `Exports are at most ${UPLOAD_LIMITS.exportBytes / 1024 ** 3} GB.` });
    if (!got.ok) return res.status(got.status).json({ error: got.error, message: got.message });
    const { dir, file } = got;
    const job = startExportImport(db, config, file, q.name);
    // The temporary folder goes with the file once the import ends.
    const done = setInterval(() => {
      if (job.state !== 'running') {
        clearInterval(done);
        discard(dir);
      }
    }, 2000);
    done.unref();
    res.json({ job });
  });

  r.get('/uploads/jobs', (_req, res) => {
    res.json({ jobs: exportJobs() });
  });

  r.get('/uploads/jobs/:id', (req, res) => {
    const job = exportJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'not_found', message: 'No such import (imports are listed until the service restarts).' });
    res.json({ job });
  });
}

import type { Router } from 'express';
import * as z from 'zod';
import type { AppDeps } from '../deps.js';
import { addPageSource, askFirst, beginFirstRun, decideFirst, dismissFirstRun, firstRunView } from '../firstrun.js';

// Get started (firstrun.ts, B): the guided first useful workflow's steps, as the bank has them. Files are uploaded with
// POST /uploads/file (its project given), as on the Import screen. Each step names the run of the guide the screen
// showed (run_id), and is refused once the guide was started again or hidden (QC402-2/8).

const Run = z.string().min(1).max(40);
const Begin = z.object({ project: z.string().trim().min(1).max(80) });
const Page = z.object({ run_id: Run, url: z.string().trim().min(1).max(2000) });
const Ask = z.object({ run_id: Run, kind: z.enum(['ask', 'brief']), question: z.string().trim().max(500).optional() });
const Dismiss = z.object({ run_id: Run.nullable() });
const Decide = z.object({ run_id: Run, decision: z.enum(['accept', 'reject']), record_id: z.string().max(40), revision_id: z.string().max(40).nullable() });

export function firstRunRoutes(r: Router, deps: AppDeps): void {
  const { db, config } = deps;
  const view = () => firstRunView(db, config.mcpResource);

  r.get('/start', (_req, res) => {
    res.json(view());
  });

  r.post('/start/begin', (req, res) => {
    beginFirstRun(db, Begin.parse(req.body).project);
    res.json(view());
  });

  r.post('/start/dismiss', (req, res) => {
    dismissFirstRun(db, Dismiss.parse(req.body).run_id);
    res.json(view());
  });

  r.post('/start/page', async (req, res) => {
    const b = Page.parse(req.body);
    const out = await addPageSource(db, b.run_id, b.url);
    res.status(out.status === 'created' ? 201 : 200).json({ outcome: out, view: view() });
  });

  r.post('/start/ask', async (req, res) => {
    const b = Ask.parse(req.body);
    const out = await askFirst(db, deps.vectors, config.playbooksDir, b.run_id, { kind: b.kind, ...(b.question !== undefined ? { question: b.question } : {}) });
    res.status(out.queued ? 201 : 200).json({ outcome: out, view: view() });
  });

  r.post('/start/decide', (req, res) => {
    const b = Decide.parse(req.body);
    decideFirst(db, b.run_id, { decision: b.decision, record_id: b.record_id, revision_id: b.revision_id });
    res.json(view());
  });
}

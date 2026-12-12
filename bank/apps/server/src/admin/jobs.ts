import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import { createJob, deleteJob, exportJob, JOB_LIMITS, jobFrom, listJobs, runJob, setJobGrant, updateJob } from '../jobs.js';
import { RecordError } from '../records.js';

// Operations → Jobs (jobs.ts, E): "make this repeatable" from an Ask or a project's brief, the job's versions, its
// standing grant, its runs, Run now, and its export.

const Param = z.object({ name: z.string().max(31), label: z.string().max(60).default(''), default: z.string().max(JOB_LIMITS.paramValueMax).default('') });
const Definition = z.object({
  question: z.string().max(JOB_LIMITS.questionMax).optional(),
  project: z.string().max(80).nullable().optional(),
  parameters: z.array(Param).max(JOB_LIMITS.parameters).optional(),
  connections: z.array(z.string().max(40)).max(10).optional(),
  criteria: z.object({ deadline_hours: z.number().int() }).optional(),
});
const Grant = z.object({ runs: z.number().int(), until: z.string().max(10) });
const Create = z.object({
  from: z.union([z.object({ kind: z.literal('ask'), work_id: z.string().max(40) }), z.object({ kind: z.literal('brief'), project: z.string().max(80) })]),
  name: z.string().max(JOB_LIMITS.nameMax).optional(),
  grant: Grant.optional(),
});

export function jobRoutes(r: Router, deps: AppDeps): void {
  const { db } = deps;

  r.get('/jobs', (_req, res) => {
    res.json({ jobs: listJobs(db), limits: JOB_LIMITS });
  });

  // Make this repeatable: a job from a run, with its own schedule; a grant if given (else it runs once given one).
  r.post('/jobs', (req, res) => {
    const b = Create.parse(req.body);
    const id = db.transaction(() => {
      const from = jobFrom(db, b.from);
      const job = createJob(db, { name: b.name?.trim() || from.name, definition: from.definition, created_from: from.created_from });
      if (b.grant) setJobGrant(db, job, b.grant);
      return job;
    })();
    audit(db, { actor: 'owner', action: 'job.create', target: id, outcome: 'ok', detail: { from: b.from.kind, grant: !!b.grant } });
    res.status(201).json({ id });
  });

  r.patch('/jobs/:id', (req, res) => {
    const b = z.object({ name: z.string().max(JOB_LIMITS.nameMax).optional(), definition: Definition.optional() }).parse(req.body);
    updateJob(db, String(req.params.id), b);
    audit(db, { actor: 'owner', action: 'job.update', target: String(req.params.id), outcome: 'ok' });
    res.json({ ok: true });
  });

  r.put('/jobs/:id/grant', (req, res) => {
    setJobGrant(db, String(req.params.id), Grant.parse(req.body));
    audit(db, { actor: 'owner', action: 'job.grant', target: String(req.params.id), outcome: 'ok' });
    res.json({ ok: true });
  });

  r.delete('/jobs/:id/grant', (req, res) => {
    setJobGrant(db, String(req.params.id), null);
    audit(db, { actor: 'owner', action: 'job.grant_revoke', target: String(req.params.id), outcome: 'ok' });
    res.json({ ok: true });
  });

  // Run now: within its grant like any run; parameter values for this run only.
  r.post('/jobs/:id/run', async (req, res) => {
    const b = z.object({ values: z.record(z.string(), z.string().max(JOB_LIMITS.paramValueMax)).optional() }).parse(req.body ?? {});
    const out = await runJob(db, deps.vectors, String(req.params.id), b.values ? { values: b.values } : {});
    audit(db, { actor: 'owner', action: 'job.run', target: String(req.params.id), outcome: 'ok', detail: { state: out.state } });
    res.json(out);
  });

  r.get('/jobs/:id/export', (req, res) => {
    const out = exportJob(db, String(req.params.id));
    res.setHeader('content-disposition', `attachment; filename="job-${String(req.params.id)}.json"`);
    res.json(out);
  });

  r.delete('/jobs/:id', (req, res) => {
    if (!deleteJob(db, String(req.params.id))) throw new RecordError('No such job.', 'not_found');
    audit(db, { actor: 'owner', action: 'job.delete', target: String(req.params.id), outcome: 'ok' });
    res.json({ ok: true });
  });
}

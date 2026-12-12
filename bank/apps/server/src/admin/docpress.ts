import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import { createPress, decideRun, deletePress, DOCPRESS_LIMITS, DocPressError, listPresses, pressNow, pressView, restartPress, runDiff, updatePress } from '../docpress.js';
import { apiFor, GitHubError, githubStatus } from '../github.js';
import { sealKey } from '../google/index.js';
import { RecordError } from '../records.js';

// Doc Press (docpress.ts): documents kept up to date with a GitHub repository's releases, the owner deciding on each
// proposed version.

const Globs = z.array(z.string().max(DOCPRESS_LIMITS.globMax)).max(DOCPRESS_LIMITS.globs);
const Create = z.object({
  name: z.string().max(DOCPRESS_LIMITS.nameMax),
  repo: z.string().max(140),
  path: z.string().max(DOCPRESS_LIMITS.pathMax).nullable().optional(),
  text: z.string().max(DOCPRESS_LIMITS.docMax).nullable().optional(),
  branch: z.string().max(DOCPRESS_LIMITS.branchMax).nullable().optional(),
  trigger: z.enum(['release', 'tag', 'manual']),
  include: Globs.nullable().optional(),
  exclude: Globs.nullable().optional(),
  project: z.string().max(80).nullable().optional(),
});
const Patch = z.object({
  name: z.string().max(DOCPRESS_LIMITS.nameMax).optional(),
  trigger: z.enum(['release', 'tag', 'manual']).optional(),
  include: Globs.nullable().optional(),
  exclude: Globs.nullable().optional(),
  project: z.string().max(80).nullable().optional(),
  status: z.enum(['active', 'paused']).optional(),
});
const Restart = z.object({ path: z.string().max(DOCPRESS_LIMITS.pathMax).nullable().optional(), text: z.string().max(DOCPRESS_LIMITS.docMax).nullable().optional() });

/** A Doc Press or GitHub error as the admin API reports it (GitHub's own messages name no secret). */
function asRecordError(err: unknown): unknown {
  if (err instanceof DocPressError) return new RecordError(err.message, err.code === 'not_found' ? 'not_found' : err.code === 'conflict' ? 'conflict' : 'invalid');
  if (err instanceof GitHubError) return new RecordError(err.status === 403 || err.status === 404 ? `${err.message}. The GitHub token needs Contents: read for this repository.` : err.message, 'invalid');
  return err;
}

async function press<T>(f: () => Promise<T> | T): Promise<T> {
  try {
    return await f();
  } catch (err) {
    throw asRecordError(err);
  }
}

export function docPressRoutes(r: Router, deps: AppDeps): void {
  const { db, config } = deps;
  const fetchImpl = deps.fetch ?? fetch;
  const github = () => {
    const a = apiFor(db, sealKey(config), fetchImpl);
    if (!a) throw new RecordError('Connect GitHub first (Import › GitHub), with a token that may read the repository’s contents.', 'conflict');
    return a;
  };

  r.get('/docpress', (_req, res) => {
    // Whether a token is kept (not unsealed: listing presses needs no GitHub access).
    res.json({ presses: listPresses(db), github: githubStatus(db).connected, limits: { doc_max: DOCPRESS_LIMITS.docMax } });
  });

  r.post('/docpress', async (req, res) => {
    const b = Create.parse(req.body);
    const p = await press(() => createPress(db, github(), b));
    audit(db, { actor: 'owner', action: 'docpress.create', target: p.id, outcome: 'ok', detail: { repo: p.repo, trigger: p.trigger, from_file: !!p.doc_path } });
    res.status(201).json(p);
  });

  r.get('/docpress/:id', async (req, res) => {
    res.json(await press(() => pressView(db, req.params.id)));
  });

  r.patch('/docpress/:id', async (req, res) => {
    const p = await press(() => updatePress(db, req.params.id, Patch.parse(req.body)));
    audit(db, { actor: 'owner', action: 'docpress.update', target: p.id, outcome: 'ok', detail: { trigger: p.trigger, status: p.status } });
    res.json(p);
  });

  r.delete('/docpress/:id', async (req, res) => {
    await press(() => deletePress(db, req.params.id));
    audit(db, { actor: 'owner', action: 'docpress.delete', target: req.params.id, outcome: 'ok' });
    res.json({ ok: true });
  });

  r.post('/docpress/:id/press', async (req, res) => {
    const out = await press(() => pressNow(db, github(), req.params.id));
    audit(db, { actor: 'owner', action: 'docpress.press', target: req.params.id, outcome: 'ok', detail: out.run ? { run: out.run.id, to: out.run.head_label } : { queued: false } });
    res.json(out.run ? { queued: true, run_id: out.run.id } : { queued: false, why: out.why });
  });

  r.post('/docpress/:id/restart', async (req, res) => {
    const b = Restart.parse(req.body);
    const p = await press(() => restartPress(db, github(), req.params.id, b));
    audit(db, { actor: 'owner', action: 'docpress.restart', target: p.id, outcome: 'ok', detail: { version: p.current_version } });
    res.json(p);
  });

  r.get('/docpress/runs/:runId', async (req, res) => {
    res.json(await press(() => runDiff(db, req.params.runId)));
  });

  r.post('/docpress/runs/:runId/:decision', async (req, res) => {
    const decision = req.params.decision;
    if (decision !== 'accept' && decision !== 'reject') throw new RecordError('Accept or reject.', 'invalid');
    const reviewed = z.object({ revision_id: z.string().max(64).nullable().optional() }).parse(req.body ?? {}).revision_id ?? null;
    const run = await press(() => decideRun(db, req.params.runId, decision, reviewed));
    audit(db, { actor: 'owner', action: `docpress.${decision}`, target: run.id, outcome: 'ok', detail: { press: run.press_id, version: run.version } });
    res.json(run);
  });
}

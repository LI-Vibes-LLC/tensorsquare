import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import { accessibleRepos, apiFor, clearToken, GitHubError, githubStatus, githubSync, removeRepo, saveRepo, saveToken } from '../github.js';
import { sealKey } from '../google/index.js';
import { RecordError } from '../records.js';
import { claimRun } from '../sources.js';

// Import → GitHub: the token (write-only), the repositories collected, and Sync now.

const RepoBody = z.object({ enabled: z.boolean().optional(), issues: z.boolean().optional(), pulls: z.boolean().optional(), project: z.string().max(80).nullable().optional() });

export function githubRoutes(r: Router, deps: AppDeps): void {
  const { db, config } = deps;
  const fetchImpl = deps.fetch ?? fetch;
  const invalid = (err: unknown) => (err instanceof GitHubError ? new RecordError(err.message, 'invalid') : err);
  const api = () => {
    const a = apiFor(db, sealKey(config), fetchImpl);
    if (!a) throw new RecordError('Add a GitHub token first.', 'invalid');
    return a;
  };
  const repoParam = (p: Record<string, unknown>) => `${String(p.owner)}/${String(p.name)}`;

  r.get('/github', (_req, res) => {
    res.json(githubStatus(db));
  });

  r.put('/github/token', async (req, res) => {
    const token = z.object({ token: z.string().max(300) }).parse(req.body).token.trim();
    try {
      const login = await saveToken(db, sealKey(config), token, fetchImpl);
      audit(db, { actor: 'owner', action: 'github.token', outcome: 'ok', detail: { login }, ip: req.ip ?? null });
      res.json(githubStatus(db));
    } catch (err) {
      throw invalid(err);
    }
  });

  r.delete('/github/token', (req, res) => {
    clearToken(db);
    audit(db, { actor: 'owner', action: 'github.token_removed', outcome: 'ok', ip: req.ip ?? null });
    res.json(githubStatus(db));
  });

  r.get('/github/available', async (_req, res) => {
    try {
      res.json({ repos: await accessibleRepos(api()) });
    } catch (err) {
      throw invalid(err);
    }
  });

  r.put('/github/repos/:owner/:name', (req, res) => {
    const b = RepoBody.parse(req.body);
    try {
      const row = saveRepo(db, repoParam(req.params), b);
      audit(db, { actor: 'owner', action: 'github.repo', target: row.repo, outcome: 'ok', detail: { enabled: !!row.enabled, issues: !!row.issues, pulls: !!row.pulls }, ip: req.ip ?? null });
      res.json(row);
    } catch (err) {
      throw invalid(err);
    }
  });

  r.delete('/github/repos/:owner/:name', (req, res) => {
    const repo = repoParam(req.params);
    if (!removeRepo(db, repo)) throw new RecordError('That repository is not collected.', 'not_found');
    audit(db, { actor: 'owner', action: 'github.repo_removed', target: repo, outcome: 'ok', ip: req.ip ?? null });
    res.json({ ok: true });
  });

  // Runs in the background; the card shows each repository's result as it lands.
  r.post('/github/sync', (_req, res) => {
    const a = api();
    if (!claimRun(db, 'github', Date.now(), true)) throw new RecordError('GitHub is paused or turned off in Sources.', 'invalid');
    void githubSync(db, a).catch(() => {});
    res.status(202).json({ started: true });
  });
}

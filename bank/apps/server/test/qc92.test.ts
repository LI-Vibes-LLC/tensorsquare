import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { apiFor, githubSync, removeRepo, saveRepo, saveToken } from '../src/github.js';
import { globMatch, projectMatches } from '../src/sources.js';
import { makeDeps } from './helpers.js';

const TOKEN = `github_pat_${'A1b2C3d4E5'.repeat(6)}`;

describe('QC round 92', () => {
  it('project patterns match in bounded time and as before', () => {
    const t = Date.now();
    expect(projectMatches(`${'*'.repeat(60)}z`, 'a'.repeat(80))).toBe(false);
    expect(projectMatches(`${'*a'.repeat(40)}z`, 'a'.repeat(80))).toBe(false);
    expect(Date.now() - t).toBeLessThan(200);
    expect(projectMatches('tensor*', 'TensorBank')).toBe(true);
    expect(projectMatches('t?nsor*k', 'tensorbank')).toBe(true);
    expect(projectMatches('(none)', null)).toBe(true);
    expect(projectMatches('*', 'x')).toBe(true);
    expect(globMatch([...'a*b'], [...'acb'])).toBe(true);
    expect(globMatch([...'a*b'], [...'acbc'])).toBe(false);
  });

  it('GitHub: a project change moves stored issues on the next sync', async () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    const impl = (async (input: string | URL | Request) =>
      String(input).endsWith('/user') ? Response.json({ login: 'tom' }) : Response.json([{ number: 1, title: 'I', state: 'open', body: 'Body.', comments: 0, updated_at: '2026-10-05T10:00:00Z' }])) as typeof fetch;
    await saveToken(db, key, TOKEN, impl);
    saveRepo(db, 'acme/app', { project: 'Alpha' });
    await githubSync(db, apiFor(db, key, impl)!);
    saveRepo(db, 'acme/app', { project: 'Beta' });
    await githubSync(db, apiFor(db, key, impl)!);
    expect((db.prepare("SELECT project FROM records WHERE source_ref = 'acme/app#1'").get() as { project: string }).project).toBe('Beta');
  });

  it('GitHub: a run from before a stop and re-add doesn’t write over the new repository', async () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    let during = () => {};
    const impl = (async (input: string | URL | Request) => {
      if (String(input).endsWith('/user')) return Response.json({ login: 'tom' });
      during();
      return Response.json([{ number: 1, title: 'I', state: 'open', body: 'Body.', comments: 0, updated_at: '2026-10-05T10:00:00Z' }]);
    }) as typeof fetch;
    await saveToken(db, key, TOKEN, impl);
    saveRepo(db, 'acme/app', {});
    during = () => {
      during = () => {};
      removeRepo(db, 'acme/app');
      saveRepo(db, 'acme/app', {});
    };
    await githubSync(db, apiFor(db, key, impl)!);
    expect(db.prepare("SELECT cursor, synced_at FROM github_repos WHERE repo = 'acme/app'").get()).toEqual({ cursor: null, synced_at: null });
    expect(db.prepare("SELECT 1 FROM records WHERE source_ref = 'acme/app#1'").get()).toBeUndefined();
  });
});

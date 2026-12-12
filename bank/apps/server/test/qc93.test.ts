import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { apiFor, githubSync, saveRepo, saveToken } from '../src/github.js';
import { createPrincipal } from '../src/principals.js';
import { projectMatches } from '../src/sources.js';
import { createTrigger, listTriggers } from '../src/triggers.js';
import { makeDeps } from './helpers.js';

describe('QC round 93', () => {
  it('a star in the pattern matches a star in the name', () => {
    expect(projectMatches('*', '*Private')).toBe(true);
    expect(projectMatches('*z', '*z')).toBe(true);
    expect(projectMatches('a*', '*a')).toBe(false);
  });

  it('a webhook’s host is kept only inside the sealed URL', () => {
    const { db } = makeDeps();
    const p = createPrincipal(db, { kind: 'assistant', name: 'Claude Code' });
    createTrigger(db, randomBytes(32), { name: 'T3', url: 'https://s3cr3t-t0ken.hooks.example.net/h', principal_id: p.id });
    expect(JSON.stringify(db.prepare('SELECT * FROM work_triggers').all())).not.toContain('s3cr3t');
    expect(JSON.stringify(listTriggers(db))).not.toContain('s3cr3t');
  });

  it('GitHub: an issue edited between page requests is not skipped', async () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    // A repository as GitHub pages it: newest change first, 50 a page.
    let issues = Array.from({ length: 101 }, (_, i) => ({ number: i + 1, title: `I${i + 1}`, state: 'open', body: `Body ${i + 1}.`, comments: 0, updated_at: new Date(Date.UTC(2026, 9, 1) + i * 60_000).toISOString() }));
    let edited = false;
    const impl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === '/user') return Response.json({ login: 'tom' });
      const since = url.searchParams.get('since');
      const page = Number(url.searchParams.get('page') ?? '1');
      const sorted = issues.filter((i) => !since || i.updated_at >= since).sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
      const slice = sorted.slice((page - 1) * 50, page * 50);
      if (page === 1 && !edited) {
        // After page one is read, an issue on it and one on a page not yet read are edited (both move to the front).
        edited = true;
        queueMicrotask(() => (issues = issues.map((i) => (i.number === 90 || i.number === 20 ? { ...i, updated_at: '2026-10-02T00:00:00.000Z', body: 'Edited.' } : i))));
      }
      const headers = page * 50 < sorted.length ? { link: `<https://api.github.com${url.pathname}?page=${page + 1}>; rel="next"` } : undefined;
      return Response.json(slice, headers ? { headers } : undefined);
    }) as typeof fetch;
    await saveToken(db, key, `github_pat_${'A1b2C3d4E5'.repeat(6)}`, impl);
    saveRepo(db, 'acme/app', {});
    for (let i = 0; i < 3; i++) await githubSync(db, apiFor(db, key, impl)!);
    const n = (db.prepare("SELECT COUNT(*) AS n FROM records WHERE source = 'github'").get() as { n: number }).n;
    expect(n).toBe(101);
    for (const n of [90, 20]) expect((db.prepare('SELECT body_md FROM records WHERE source_ref = ?').get(`acme/app#${n}`) as { body_md: string }).body_md).toContain('Edited.');
  });
});
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { apiFor, githubSync, saveRepo, saveToken } from '../src/github.js';
import { saveMemory } from '../src/memory.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { makeDeps } from './helpers.js';

const TOKEN = `github_pat_${'A1b2C3d4E5'.repeat(6)}`;

/** A repository as GitHub pages it: newest change first, 50 a page, honouring since. */
function pagedRepo(initial: { number: number; title: string; state: string; body: string; comments: number; updated_at: string }[]) {
  const state = { issues: initial, onPage: (_page: number) => {} };
  const impl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === '/user') return Response.json({ login: 'tom' });
    const since = url.searchParams.get('since');
    const page = Number(url.searchParams.get('page') ?? '1');
    const sorted = state.issues.filter((i) => !since || i.updated_at >= since).sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
    const slice = sorted.slice((page - 1) * 50, page * 50);
    state.onPage(page);
    const headers = page * 50 < sorted.length ? { link: `<https://api.github.com${url.pathname}?page=${page + 1}>; rel="next"` } : undefined;
    return Response.json(slice, headers ? { headers } : undefined);
  }) as typeof fetch;
  return { state, impl };
}

describe('QC round 94', () => {
  it('a bare id names a record it can read or is refused, whether or not such a record exists', () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const out = saveMemory(db, app, { title: 'Note', content_md: 'From "id": "rec_01k8z3abcdefghjkmnpqrstvwx".' });
    expect(out).toMatchObject({ status: 'rejected', errors: ['Citation 1 is not a TensorBank record you can read.'] });
  });

  it('GitHub: an issue that shifts a page when one ahead of it is deleted is still read', async () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    const repo = pagedRepo(Array.from({ length: 101 }, (_, i) => ({ number: i + 1, title: `I${i + 1}`, state: 'open', body: `Body ${i + 1}.`, comments: 0, updated_at: new Date(Date.UTC(2026, 9, 1) + i * 60_000).toISOString() })));
    let deleted = false;
    repo.state.onPage = (page) => {
      // After page one is read, an issue on it is deleted: the rest move up one place.
      if (page === 1 && !deleted) (deleted = true), queueMicrotask(() => (repo.state.issues = repo.state.issues.filter((i) => i.number !== 100)));
    };
    await saveToken(db, key, TOKEN, repo.impl);
    saveRepo(db, 'acme/app', {});
    for (let i = 0; i < 3; i++) await githubSync(db, apiFor(db, key, repo.impl)!);
    expect((db.prepare("SELECT COUNT(*) AS n FROM records WHERE source = 'github'").get() as { n: number }).n).toBe(101);
    expect(db.prepare("SELECT scan_page, cursor FROM github_repos").get()).toMatchObject({ scan_page: 0, cursor: expect.any(String) });
  });

  it('GitHub: an edit in the same second as the stored copy is read again', async () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    const T = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
    const repo = pagedRepo([{ number: 1, title: 'I', state: 'open', body: 'First.', comments: 0, updated_at: T }]);
    await saveToken(db, key, TOKEN, repo.impl);
    saveRepo(db, 'acme/app', {});
    await githubSync(db, apiFor(db, key, repo.impl)!);
    repo.state.issues = [{ ...repo.state.issues[0]!, body: 'Second, same second.' }];
    await githubSync(db, apiFor(db, key, repo.impl)!);
    expect((db.prepare("SELECT body_md FROM records WHERE source_ref = 'acme/app#1'").get() as { body_md: string }).body_md).toContain('Second, same second.');
  });
});
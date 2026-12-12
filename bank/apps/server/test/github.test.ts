import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { apiFor, githubSync, renderIssue, saveRepo, saveToken, validRepo } from '../src/github.js';
import { getTags } from '../src/records.js';
import { saveSourceRule } from '../src/sources.js';
import { makeDeps } from './helpers.js';

const TOKEN = `github_pat_${'A1b2C3d4E5'.repeat(6)}`;

function fakeGitHub() {
  const seen: string[] = [];
  const issues = [
    { number: 1, title: 'Bug in export', state: 'open', body: 'Export fails. Token ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789 leaked.', user: { login: 'tom' }, labels: [{ name: 'bug' }], comments: 1, created_at: '2026-10-01T10:00:00Z', updated_at: '2026-10-02T10:00:00Z', html_url: 'https://github.com/acme/app/issues/1' },
    { number: 2, title: 'Add OpenRouter', state: 'closed', body: 'Done.', user: { login: 'tom' }, labels: [], comments: 0, created_at: '2026-10-03T10:00:00Z', updated_at: '2026-10-04T10:00:00Z', pull_request: { merged_at: '2026-10-04T10:00:00Z' } },
  ];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push(url);
    expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
    if (url.endsWith('/user')) return Response.json({ login: 'tom' });
    if (url.includes('/issues/1/comments')) return Response.json([{ user: { login: 'sam' }, body: 'Seen it too.', created_at: '2026-10-02T09:00:00Z' }]);
    if (url.includes('/repos/acme/app/issues?')) return Response.json(issues);
    return new Response('nope', { status: 404 });
  }) as typeof fetch;
  return { impl, seen };
}

describe('GitHub source', () => {
  it('collects issues and pull requests with their comments, redacted, one record each, and resumes from its cursor', async () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    const gh = fakeGitHub();
    expect(await saveToken(db, key, TOKEN, gh.impl)).toBe('tom');
    expect(JSON.stringify(db.prepare('SELECT * FROM github_connection').all())).not.toContain(TOKEN);
    saveRepo(db, 'acme/app', {});
    const out = await githubSync(db, apiFor(db, key, gh.impl)!);
    expect(out).toMatchObject({ repos: 1, created: 2, failed: 0 });
    const issue = db.prepare("SELECT id, title, body_md, type, project FROM records WHERE source = 'github' AND source_ref = 'acme/app#1'").get() as { id: string; title: string; body_md: string; type: string; project: string };
    expect(issue).toMatchObject({ title: 'acme/app#1: Bug in export', type: 'issue', project: 'app' });
    expect(issue.body_md).toContain('### @sam');
    expect(issue.body_md).toContain('Seen it too.');
    expect(issue.body_md).not.toContain('ghp_aBcD');
    expect(getTags(db, issue.id).map((t) => t.tag)).toEqual(expect.arrayContaining(['github', 'issue']));
    expect((db.prepare("SELECT type FROM records WHERE source_ref = 'acme/app#2'").get() as { type: string }).type).toBe('pull_request');
    expect((db.prepare("SELECT cursor FROM github_repos WHERE repo = 'acme/app'").get() as { cursor: string }).cursor).toBe('2026-10-04T10:00:00Z');
    await githubSync(db, apiFor(db, key, gh.impl)!);
    expect(gh.seen.filter((u) => u.includes('/issues?')).at(-1)).toContain('since=2026-10-04T09%3A59%3A59');
  });

  it('follows its source rule and its repository choices', async () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    const gh = fakeGitHub();
    await saveToken(db, key, TOKEN, gh.impl);
    saveRepo(db, 'acme/app', { pulls: false });
    saveSourceRule(db, 'github', { min_chars: 10 });
    const out = await githubSync(db, apiFor(db, key, gh.impl)!);
    expect(out).toMatchObject({ created: 1 });
    expect(db.prepare("SELECT 1 FROM records WHERE source_ref = 'acme/app#2'").get()).toBeUndefined();
    expect(validRepo('acme/app')).toBe(true);
    expect(validRepo('../etc')).toBe(false);
    expect(renderIssue('a/b', { number: 3, title: 'T', body: null }, []).body).toContain('*No description.*');
  });
});

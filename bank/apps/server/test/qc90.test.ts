import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readFilter } from '../src/agents.js';
import { apiFor, defaultProject, githubSync, renderIssue, saveRepo, saveToken } from '../src/github.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { getTags, ingestSourceItem, insertRecord, LINEAGE_INCOMPLETE_TAG, markLineageIncomplete, ownerEditRecord, recordIdsIn } from '../src/records.js';
import { saveSourceRule } from '../src/sources.js';
import { makeDeps } from './helpers.js';

describe('QC round 90', () => {
  it('finds a record id right after a JSON escape', () => {
    const id = 'rec_01k8z3abcdefghjkmnpqrstvwx';
    expect(recordIdsIn(`{"text":"secret plan\\n${id} more"}`)).toEqual([id]);
    expect(recordIdsIn(`x\\u00e9${id}`)).toEqual([id]);
    expect(recordIdsIn(`word${id}`)).toEqual([]);
  });

  it('a pending lineage reason restricts the record even if its tag is removed by an edit', () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const id = ingestSourceItem(db, { source: 'claude-code', sourceRef: 's1', type: 'conversation', title: 'S', bodyMd: 'Text.' }).recordId;
    const before = (db.prepare('SELECT updated_at FROM records WHERE id = ?').get(id) as { updated_at: string }).updated_at;
    markLineageIncomplete(db, id, 'overflow');
    expect((db.prepare('SELECT updated_at FROM records WHERE id = ?').get(id) as { updated_at: string }).updated_at).not.toBe(before);
    ownerEditRecord(db, id, { tags: [] });
    expect(getTags(db, id).map((t) => t.tag)).not.toContain(LINEAGE_INCOMPLETE_TAG);
    const f = readFilter(app);
    expect(db.prepare(`SELECT 1 FROM records r WHERE r.id = ? AND ${f.sql}`).get(id, ...f.args)).toBeUndefined();
  });

  it('a legacy reason clears with the next complete observation', () => {
    const { db } = makeDeps();
    const id = ingestSourceItem(db, { source: 'codex', sourceRef: 'c1', type: 'conversation', title: 'S', bodyMd: 'Text.' }).recordId;
    markLineageIncomplete(db, id, 'legacy');
    ingestSourceItem(db, { source: 'codex', sourceRef: 'c1', type: 'conversation', title: 'S', bodyMd: 'Text.', tags: [LINEAGE_INCOMPLETE_TAG] });
    expect(db.prepare('SELECT 1 FROM lineage_pending WHERE record_id = ?').get(id)).toBeTruthy();
    ingestSourceItem(db, { source: 'codex', sourceRef: 'c1', type: 'conversation', title: 'S', bodyMd: 'Text, re-rendered.' });
    expect(db.prepare("SELECT reason FROM lineage_pending WHERE record_id = ?").all(id)).toEqual([{ reason: 'overflow' }]);
  });

  it('GitHub redacts each field before cutting it', () => {
    const token = 'ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789';
    const comment = `${'x'.repeat(3990)} ${token}`;
    const doc = renderIssue('a/b', { number: 1, title: `${'t'.repeat(190)} ${token}`, body: 'b' }, [{ body: comment }]);
    expect(doc.body).not.toContain('ghp_aBc');
    expect(doc.title).not.toContain('ghp_aBc');
  });

  it('GitHub: items left out don’t hold the checkpoint back; long repository names get a valid project', async () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    const TOKEN = `github_pat_${'A1b2C3d4E5'.repeat(6)}`;
    const T = '2026-10-05T10:00:00Z';
    // 120 issues sharing one time (issues are off), then a pull request.
    const list = [
      ...Array.from({ length: 120 }, (_, i) => ({ number: i + 1, title: `I${i}`, state: 'open', body: 'b', comments: 0, updated_at: T })),
      { number: 500, title: 'PR', state: 'open', body: 'A pull request.', comments: 0, updated_at: '2026-10-06T10:00:00Z', pull_request: {} },
    ];
    const impl = (async (input: string | URL | Request) => (String(input).endsWith('/user') ? Response.json({ login: 'tom' }) : Response.json(list))) as typeof fetch;
    await saveToken(db, key, TOKEN, impl);
    saveRepo(db, 'acme/app', { issues: false });
    await githubSync(db, apiFor(db, key, impl)!);
    expect(db.prepare("SELECT 1 FROM records WHERE source_ref = 'acme/app#500'").get()).toBeTruthy();
    // Rule-skipped ones are remembered by version and don't count again.
    saveSourceRule(db, 'github', { min_chars: 100_000 });
    expect(defaultProject(`acme/${'r'.repeat(100)}`)).toHaveLength(80);
  });

  it('legacy restriction applies through lineage to what is built on it', () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const src = ingestSourceItem(db, { source: 'codex', sourceRef: 'c2', type: 'conversation', title: 'S', bodyMd: 'Text.' }).recordId;
    const derived = insertRecord(db, { kind: 'derived', type: 'summary', title: 'D', source: 'ai', bodyMd: `Of [${src}]`, originKind: 'ai' });
    db.prepare("INSERT INTO edges (id, src_id, dst_id, rel, created_at) VALUES ('edg_x', ?, ?, 'derived_from', ?)").run(derived, src, new Date().toISOString());
    markLineageIncomplete(db, src, 'legacy');
    const f = readFilter(app);
    expect(db.prepare(`SELECT 1 FROM records r WHERE r.id = ? AND ${f.sql}`).get(derived, ...f.args)).toBeUndefined();
  });
});

import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { apiFor, githubSync, saveRepo, saveToken } from '../src/github.js';
import { loadPlaybook } from '../src/playbooks.js';
import { clearPriceCache, openRouterRun, saveKey, saveSettings } from '../src/openrouter.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { citeFromOriginalText, getTags, ingestSourceItem, insertRecord, LINEAGE_INCOMPLETE_TAG, ownerEditRecord } from '../src/records.js';
import { saveRoute } from '../src/routing.js';
import { createWorkItem, nextWork } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const tagged = (db: ReturnType<typeof makeDeps>['db'], id: string) => getTags(db, id).some((t) => t.tag === LINEAGE_INCOMPLETE_TAG);

/** A session first collected with its original, then grown past the original limit (overflowing, no original). */
function grown(db: ReturnType<typeof makeDeps>['db'], sameText = false) {
  const sha = 'a'.repeat(64);
  db.prepare("INSERT INTO artifacts (sha256, size, mime, filename, storage, created_at) VALUES (?, 3, 'text/plain', NULL, 'file', ?)").run(sha, '2026-10-01T00:00:00Z');
  const id = ingestSourceItem(db, { source: 'claude-code', sourceRef: 's1', type: 'conversation', title: 'S', bodyMd: 'Old text.', originalSha256: sha, sourceModifiedAt: '2026-10-01T00:00:00Z' }).recordId;
  citeFromOriginalText(db, id, sha, 'old', { current: true });
  ingestSourceItem(db, { source: 'claude-code', sourceRef: 's1', type: 'conversation', title: 'S', bodyMd: sameText ? 'Old text.' : 'Newer text.', tags: [LINEAGE_INCOMPLETE_TAG], sourceModifiedAt: '2026-10-02T00:00:00Z' });
  return { id, sha };
}

describe('QC round 89', () => {
  it('an older original never lifts lineage-incomplete: after an owner edit, or when the overflowing text was unchanged', () => {
    for (const sameText of [false, true]) {
      const { db } = makeDeps();
      const { id, sha } = grown(db, sameText);
      expect(tagged(db, id)).toBe(true);
      if (!sameText) ownerEditRecord(db, id, { bodyMd: 'Owner wording.' });
      // The older upload, replayed, with its original.
      const replay = ingestSourceItem(db, { source: 'claude-code', sourceRef: 's1', type: 'conversation', title: 'S', bodyMd: 'Old text.', originalSha256: sha, sourceModifiedAt: '2026-10-01T00:00:00Z' });
      expect(replay).toMatchObject({ status: 'unchanged', stale: true });
      citeFromOriginalText(db, id, sha, 'old', { current: false });
      expect(tagged(db, id)).toBe(true);
    }
  });

  it('a later observation with its own original lifts it; an owner can’t lose it by a source dropping the tag', () => {
    const { db } = makeDeps();
    const { id } = grown(db);
    // A newer observation arriving without the tag doesn't lift it either (no original came with it).
    ingestSourceItem(db, { source: 'claude-code', sourceRef: 's1', type: 'conversation', title: 'S', bodyMd: 'Newest text.', tags: [], sourceModifiedAt: '2026-10-03T00:00:00Z' });
    expect(tagged(db, id)).toBe(true);
    const sha2 = 'b'.repeat(64);
    db.prepare("INSERT INTO artifacts (sha256, size, mime, filename, storage, created_at) VALUES (?, 3, 'text/plain', NULL, 'file', ?)").run(sha2, new Date().toISOString());
    ingestSourceItem(db, { source: 'claude-code', sourceRef: 's1', type: 'conversation', title: 'S', bodyMd: 'Newest text, whole.', originalSha256: sha2, sourceModifiedAt: '2026-10-04T00:00:00Z' });
    citeFromOriginalText(db, id, sha2, 'whole', { current: true });
    expect(tagged(db, id)).toBe(false);
  });

  it('GitHub: an item sharing a stored item’s time that failed is read again', async () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    const TOKEN = `github_pat_${'A1b2C3d4E5'.repeat(6)}`;
    const T = '2026-10-05T10:00:00Z';
    const issues = [1, 2].map((n) => ({ number: n, title: `Issue ${n}`, state: 'open', body: `Body ${n}.`, comments: 0, updated_at: T, created_at: T }));
    const seen: string[] = [];
    const impl = (async (input: string | URL | Request) => {
      const url = String(input);
      seen.push(url);
      if (url.endsWith('/user')) return Response.json({ login: 'tom' });
      return Response.json(issues);
    }) as typeof fetch;
    await saveToken(db, key, TOKEN, impl);
    saveRepo(db, 'acme/app', {});
    db.exec("CREATE TRIGGER qc89_fail BEFORE INSERT ON records WHEN NEW.source_ref = 'acme/app#2' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    await githubSync(db, apiFor(db, key, impl)!);
    db.exec('DROP TRIGGER qc89_fail');
    await githubSync(db, apiFor(db, key, impl)!);
    expect(db.prepare("SELECT 1 FROM records WHERE source_ref = 'acme/app#2'").get()).toBeTruthy();
    // The scan completed on the second run; the next one reads from a second before its newest change.
    await githubSync(db, apiFor(db, key, impl)!);
    expect(seen.filter((u) => u.includes('/issues?')).at(-1)).toContain('since=2026-10-05T09%3A59%3A59');
  });

  it('GitHub: a re-read asked for during a run isn’t overwritten by the run’s checkpoint', async () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    const TOKEN = `github_pat_${'A1b2C3d4E5'.repeat(6)}`;
    let during = () => {};
    const impl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/user')) return Response.json({ login: 'tom' });
      during();
      return Response.json([{ number: 1, title: 'Issue', state: 'open', body: 'Body.', comments: 0, updated_at: '2026-10-05T10:00:00Z' }]);
    }) as typeof fetch;
    await saveToken(db, key, TOKEN, impl);
    saveRepo(db, 'acme/app', { pulls: false });
    during = () => void saveRepo(db, 'acme/app', { pulls: true }); // turned on while the page is fetched
    await githubSync(db, apiFor(db, key, impl)!);
    expect((db.prepare("SELECT cursor FROM github_repos WHERE repo = 'acme/app'").get() as { cursor: string | null }).cursor).toBeNull();
  });

  it('remaining work counts routing for a connection without limits', () => {
    const { db } = makeDeps();
    const first = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Claude Code' }).id)!;
    const second = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan notes.', originKind: 'owner', reviewState: 'confirmed' });
    createWorkItem(db, 'summarize', [rec]);
    createWorkItem(db, 'summarize', [rec]);
    saveRoute(db, 'summarize', [first.id, second.id], 60, () => true);
    const b = nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'summarize'), 1, { principal: second });
    expect(b.items).toEqual([]);
    expect(b.remaining_after_batch).toBe(0);
  });

  it('OpenRouter makes no call past the per-item failure limit, a retry included', async () => {
    clearPriceCache();
    const { db } = makeDeps();
    const sealKey = randomBytes(32);
    const MODEL = 'acme/writer-1';
    saveKey(db, sealKey, `sk-or-v1-${'a1b2c3d4'.repeat(8)}`);
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan notes.', originKind: 'owner', reviewState: 'confirmed' });
    const w = createWorkItem(db, 'summarize', [rec]);
    for (let i = 0; i < 2; i++) db.prepare("INSERT INTO openrouter_calls (id, at, month, task, work_id, model, reserved_usd, cost_usd, outcome) VALUES (?, ?, ?, 'summarize', ?, ?, 0, 0, 'rejected')").run(`orc_x${i}`, new Date().toISOString(), new Date().toISOString().slice(0, 7), w, MODEL);
    saveSettings(db, { enabled: true, default_model: MODEL, monthly_cap_usd: 1 }, ['summarize']);
    let calls = 0;
    const impl = (async (input: string | URL | Request) => {
      if (String(input).endsWith('/models')) return Response.json({ data: [{ id: MODEL, name: 'W', pricing: { prompt: '0.000001', completion: '0.000002' } }] });
      calls++;
      return Response.json({ choices: [{ message: { content: '{"title":"x","summary_md":"no citation"}' } }] });
    }) as typeof fetch;
    await openRouterRun(db, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl: impl, force: true });
    expect(calls).toBe(1);
  });
});

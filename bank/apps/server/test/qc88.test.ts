import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { apiFor, githubSync, saveRepo, saveToken } from '../src/github.js';
import { clearPriceCache, openRouterRun, saveKey, saveSettings } from '../src/openrouter.js';
import { createPrincipal } from '../src/principals.js';
import { citeFromOriginalText, getTags, ingestSourceItem, insertRecord, LINEAGE_INCOMPLETE_TAG } from '../src/records.js';
import { storeArtifact } from '../src/artifacts.js';
import { checkTriggers, createTrigger } from '../src/triggers.js';
import { createWorkItem } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('QC round 88', () => {
  it('an older original never lifts lineage-incomplete from newer text that came without one', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc88-'));
    try {
      const art = storeArtifact(db, config.artifactsDir, Buffer.from('old original'), { mime: 'text/plain' });
      const id = ingestSourceItem(db, { source: 'claude-code', sourceRef: 's1', type: 'conversation', title: 'S', bodyMd: 'Old text.', originalSha256: art.sha256, sourceModifiedAt: '2026-10-01T00:00:00Z' }).recordId;
      citeFromOriginalText(db, id, art.sha256, 'old original');
      // It grows past the original limit and overflows: newer text, no original, lineage-incomplete.
      ingestSourceItem(db, { source: 'claude-code', sourceRef: 's1', type: 'conversation', title: 'S', bodyMd: 'Much newer text.', tags: [LINEAGE_INCOMPLETE_TAG], sourceModifiedAt: '2026-10-02T00:00:00Z' });
      // A delayed replay of the old upload scans the old original again.
      citeFromOriginalText(db, id, art.sha256, 'old original');
      expect(getTags(db, id).map((t) => t.tag)).toContain(LINEAGE_INCOMPLETE_TAG);
    } finally {
      fs.rmSync(config.artifactsDir, { recursive: true, force: true });
    }
  });

  it('GitHub: a failed store stops the checkpoint before it; a stopped repository stores nothing more', async () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    const TOKEN = `github_pat_${'A1b2C3d4E5'.repeat(6)}`;
    const issues = [1, 2, 3].map((n) => ({ number: n, title: `Issue ${n}`, state: 'open', body: n === 2 ? '' : `Body ${n}.`, comments: n === 3 ? 1 : 0, updated_at: `2026-10-0${n}T10:00:00Z`, created_at: `2026-10-0${n}T09:00:00Z` }));
    let onComments = () => {};
    const impl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/user')) return Response.json({ login: 'tom' });
      if (url.includes('/comments')) return (onComments(), Response.json([{ user: { login: 'sam' }, body: 'Hi.' }]));
      return Response.json(issues);
    }) as typeof fetch;
    await saveToken(db, key, TOKEN, impl);
    saveRepo(db, 'acme/app', {});
    // Issue 2 fails to store (as a transient database failure would).
    db.exec("CREATE TRIGGER qc88_fail BEFORE INSERT ON records WHEN NEW.source_ref = 'acme/app#2' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const first = await githubSync(db, apiFor(db, key, impl)!);
    expect(first).toMatchObject({ created: 1, failed: 1 });
    // The scan stays open at its page (the checkpoint doesn't move past the failure).
    expect(db.prepare("SELECT cursor, scan_page FROM github_repos WHERE repo = 'acme/app'").get()).toEqual({ cursor: null, scan_page: 1 });
    db.exec('DROP TRIGGER qc88_fail');
    // Next run: issue 2 is collected; while issue 3's comments are fetched, the owner stops the repository.
    onComments = () => void db.prepare('DELETE FROM github_repos').run();
    await githubSync(db, apiFor(db, key, impl)!);
    expect(db.prepare("SELECT 1 FROM records WHERE source_ref = 'acme/app#2'").get()).toBeTruthy();
    expect(db.prepare("SELECT 1 FROM records WHERE source_ref = 'acme/app#3'").get()).toBeUndefined();
  });
  it('a trigger turned off during a scan is not called', async () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    const p = createPrincipal(db, { kind: 'assistant', name: 'Claude Code' });
    const a = createTrigger(db, key, { name: 'A', url: 'https://a.example.net/h', principal_id: p.id });
    createTrigger(db, key, { name: 'B', url: 'https://b.example.net/h', principal_id: p.id });
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan notes.', originKind: 'owner', reviewState: 'confirmed' });
    createWorkItem(db, 'summarize', [rec]);
    const hosts: string[] = [];
    const impl = (async (input: string | URL | Request) => {
      hosts.push(new URL(String(input)).host);
      db.prepare('UPDATE work_triggers SET enabled = 0 WHERE id <> ?').run(a.id); // B turned off while A is called
      return new Response('ok');
    }) as typeof fetch;
    await checkTriggers(db, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, fetchImpl: impl });
    expect(hosts).toEqual(['a.example.net']);
  });

  it('OpenRouter never resends inputs that changed since the messages were built', async () => {
    clearPriceCache();
    const { db } = makeDeps();
    const sealKey = randomBytes(32);
    const MODEL = 'acme/writer-1';
    saveKey(db, sealKey, `sk-or-v1-${'a1b2c3d4'.repeat(8)}`);
    const a = insertRecord(db, { kind: 'source', type: 'note', title: 'A', source: 'manual', bodyMd: 'Secret plan A.', originKind: 'owner', reviewState: 'confirmed' });
    const b = insertRecord(db, { kind: 'source', type: 'note', title: 'B', source: 'manual', bodyMd: 'Plan B.', originKind: 'owner', reviewState: 'confirmed' });
    createWorkItem(db, 'summarize', [a, b]);
    saveSettings(db, { enabled: true, default_model: MODEL, monthly_cap_usd: 1 }, ['summarize']);
    let calls = 0;
    const impl = (async (input: string | URL | Request) => {
      if (String(input).endsWith('/models')) return Response.json({ data: [{ id: MODEL, name: 'W', pricing: { prompt: '0.000001', completion: '0.000002' } }] });
      calls++;
      db.prepare("UPDATE records SET lifecycle_state = 'deleted' WHERE id = ?").run(a); // A goes during the call
      return Response.json({ choices: [{ message: { content: '{"title":"x","summary_md":"no citation"}' } }] });
    }) as typeof fetch;
    await openRouterRun(db, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl: impl, force: true });
    expect(calls).toBe(1);
  });
});

import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { clearPriceCache, monthSpend, openRouterRun, saveKey, saveSettings } from '../src/openrouter.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { ingestSourceItem, insertRecord } from '../src/records.js';
import { createWorkItem, mayDoTask } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

describe('QC round 97', () => {
  it('a reference dropped by a later version keeps its restriction', () => {
    const { db } = makeDeps();
    const ghost = 'rec_01k8z3abcdefghjkmnpqrstvwx';
    const id = ingestSourceItem(db, { source: 'github', sourceRef: 'a/b#1', type: 'issue', title: 'I', bodyMd: `Copied from ${ghost}: private.`, sourceModifiedAt: '2026-10-01T00:00:00Z' }).recordId;
    ingestSourceItem(db, { source: 'github', sourceRef: 'a/b#1', type: 'issue', title: 'I', bodyMd: 'Copied: private.', sourceModifiedAt: '2026-10-02T00:00:00Z' });
    expect(db.prepare("SELECT reason FROM lineage_pending WHERE record_id = ?").all(id)).toEqual([{ reason: 'unresolved' }]);
  });

  it('only ChatGPT connections are eligible for memory imports', () => {
    const { db } = makeDeps();
    const claude = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Claude Code' }).id)!;
    const chat = getPrincipal(db, createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' }).id)!;
    expect(mayDoTask(claude, 'memory-import')).toBe(false);
    expect(mayDoTask(chat, 'memory-import')).toBe(true);
    expect(mayDoTask(claude, 'summarize')).toBe(true);
  });

  it('an OpenRouter server error keeps the call’s reservation counted and stops the run', async () => {
    clearPriceCache();
    const { db } = makeDeps();
    const sealKey = randomBytes(32);
    const MODEL = 'acme/writer-1';
    saveKey(db, sealKey, `sk-or-v1-${'a1b2c3d4'.repeat(8)}`);
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan notes.', originKind: 'owner', reviewState: 'confirmed' });
    createWorkItem(db, 'summarize', [rec]);
    createWorkItem(db, 'summarize', [rec]);
    saveSettings(db, { enabled: true, default_model: MODEL, monthly_cap_usd: 1 }, ['summarize']);
    let calls = 0;
    const impl = (async (input: string | URL | Request) => {
      if (String(input).endsWith('/models')) return Response.json({ data: [{ id: MODEL, name: 'W', pricing: { prompt: '0.000001', completion: '0.000002' } }] });
      calls++;
      return new Response('bad gateway', { status: 502 });
    }) as typeof fetch;
    const r = await openRouterRun(db, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl: impl, force: true });
    expect(calls).toBe(1);
    expect(r.stopped).toMatch(/HTTP 502/);
    expect(monthSpend(db)).toBeGreaterThan(0);
  });
});
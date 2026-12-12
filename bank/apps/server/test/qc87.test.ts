import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readFilter } from '../src/agents.js';
import { storeArtifact } from '../src/artifacts.js';
import { saveFolder } from '../src/google/drive.js';
import { citeFromOriginals } from '../src/maintenance.js';
import { saveMemory } from '../src/memory.js';
import { clearPriceCache, openRouterRun, saveKey, saveSettings, worstCase } from '../src/openrouter.js';
import { createPrincipal, getPrincipal, type Principal } from '../src/principals.js';
import { addEdge, getTags, ingestSourceItem, insertRecord, LINEAGE_INCOMPLETE_TAG } from '../src/records.js';
import { saveSourceRule } from '../src/sources.js';
import { createWorkItem } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const readable = (db: ReturnType<typeof makeDeps>['db'], p: Principal) => {
  const f = readFilter(p);
  return new Set((db.prepare(`SELECT r.id FROM records r WHERE ${f.sql}`).all(...f.args) as { id: string }[]).map((r) => r.id));
};

describe('QC round 87', () => {
  it('a record with an unreadable original is out of every app’s reach, with what is built on it, until it is read', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc87-'));
    try {
      const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
      const art = storeArtifact(db, config.artifactsDir, Buffer.from('{"text":"session"}'), { mime: 'application/json' });
      const session = ingestSourceItem(db, { source: 'claude-code', sourceRef: 's1', type: 'conversation', title: 'Session', bodyMd: 'A session.', originalSha256: art.sha256 }).recordId;
      const summary = insertRecord(db, { kind: 'derived', type: 'summary', title: 'Summary', source: 'ai', bodyMd: `Of [${session}]`, originKind: 'ai' });
      addEdge(db, summary, session, 'derived_from', { origin: 'system' });
      // The original goes missing before it was scanned.
      const kept = new Map<string, Buffer>();
      for (const f of fs.readdirSync(config.artifactsDir, { recursive: true }) as string[]) {
        const full = path.join(config.artifactsDir, f);
        if (fs.statSync(full).isFile()) (kept.set(full, fs.readFileSync(full)), fs.rmSync(full));
      }
      citeFromOriginals(db, config.artifactsDir);
      expect(getTags(db, session).map((t) => t.tag)).toContain(LINEAGE_INCOMPLETE_TAG);
      const seen = readable(db, app);
      expect(seen.has(session)).toBe(false);
      expect(seen.has(summary)).toBe(false);
      // Back and read: the restriction lifts.
      for (const [full, bytes] of kept) fs.writeFileSync(full, bytes);
      citeFromOriginals(db, config.artifactsDir);
      expect(getTags(db, session).map((t) => t.tag)).not.toContain(LINEAGE_INCOMPLETE_TAG);
      expect(readable(db, app).has(session)).toBe(true);
    } finally {
      fs.rmSync(config.artifactsDir, { recursive: true, force: true });
    }
  });

  it('an overflowed session without an original stays lineage-incomplete for apps, not only bots', () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const id = ingestSourceItem(db, { source: 'claude-code', sourceRef: 's2', type: 'conversation', title: 'Big', bodyMd: 'A big session.', tags: [LINEAGE_INCOMPLETE_TAG] }).recordId;
    expect(readable(db, app).has(id)).toBe(false);
  });

  it('a rule’s privacy tag stays the rule’s when the item brings the same tag', () => {
    const { db } = makeDeps();
    saveSourceRule(db, 'gcal', { privacy: 'owner-only' });
    const id = ingestSourceItem(db, { source: 'gcal', sourceRef: 'e1', type: 'event', title: 'Event', bodyMd: 'An event.', tags: ['owner-only'] }).recordId;
    expect(getTags(db, id).find((t) => t.tag === 'owner-only')?.origin).toBe('rule');
    // A later source update without the tag doesn't drop it.
    ingestSourceItem(db, { source: 'gcal', sourceRef: 'e1', type: 'event', title: 'Event', bodyMd: 'An event, moved.', tags: [] });
    expect(getTags(db, id).map((t) => t.tag)).toContain('owner-only');
  });

  it('an empty "only these subfolders" list stays "only" (collects nothing)', () => {
    const { db } = makeDeps();
    saveFolder(db, { folder_id: 'folder-abc', name: 'Work', project: null, collect: true, subfolder_mode: 'only', subfolders: [] });
    expect(db.prepare('SELECT subfolder_mode FROM drive_folders WHERE folder_id = ?').get('folder-abc')).toEqual({ subfolder_mode: 'only' });
  });

  it('a rule’s default project survives the item arriving again without one', () => {
    const { db } = makeDeps();
    saveSourceRule(db, 'codex', { default_project: 'Inbox' });
    const id = ingestSourceItem(db, { source: 'codex', sourceRef: 'c1', type: 'conversation', title: 'Chat', bodyMd: 'Hello.', project: null }).recordId;
    ingestSourceItem(db, { source: 'codex', sourceRef: 'c1', type: 'conversation', title: 'Chat', bodyMd: 'Hello.', project: null });
    ingestSourceItem(db, { source: 'codex', sourceRef: 'c1', type: 'conversation', title: 'Chat', bodyMd: 'Hello again.', project: null });
    expect((db.prepare('SELECT project FROM records WHERE id = ?').get(id) as { project: string }).project).toBe('Inbox');
  });

  it('app saves follow their source’s review default', () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    saveSourceRule(db, 'codex', { review: 'confirmed' });
    const out = saveMemory(db, app, { title: 'Preference', content_md: 'Prefers short answers.' });
    expect(out.status).toBe('saved');
    if (out.status === 'saved') expect((db.prepare('SELECT review_state FROM records WHERE id = ?').get(out.record_id) as { review_state: string }).review_state).toBe('confirmed');
  });

  it('bounds the prompt by bytes, so text dense in tokens is reserved in full', () => {
    const price = { id: 'a/b', name: '', prompt: 1e-6, completion: 0, request: 0, reasoning: 0, context_length: null };
    const cjk = '漢'.repeat(1000); // 3 bytes each
    expect(worstCase(price, Buffer.byteLength(cjk), 1, 0)).toBeGreaterThanOrEqual(3000 * 1e-6);
  });

  describe('OpenRouter runs', () => {
    const KEY = `sk-or-v1-${'a1b2c3d4'.repeat(8)}`;
    const MODEL = 'acme/writer-1';
    const TASKS = ['summarize', 'digest', 'commitments', 'answer', 'brief', 'briefing', 'conflicts', 'bot-index'];
    const hook = (onChat: (n: number) => string) => {
      let n = 0;
      return (async (input: string | URL | Request) => {
        if (String(input).endsWith('/models')) return Response.json({ data: [{ id: MODEL, name: 'W', pricing: { prompt: '0.000001', completion: '0.000002' } }] });
        return Response.json({ choices: [{ message: { content: onChat(n++) } }], usage: { cost: 0.001 } });
      }) as typeof fetch;
    };

    it('stops when turned off during a call, and never retries for a worker that may no longer submit', async () => {
      clearPriceCache();
      const { db } = makeDeps();
      const sealKey = randomBytes(32);
      saveKey(db, sealKey, KEY);
      const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Launch moved to May.', originKind: 'owner', reviewState: 'confirmed' });
      createWorkItem(db, 'summarize', [rec]);
      createWorkItem(db, 'summarize', [rec]);
      saveSettings(db, { enabled: true, default_model: MODEL, monthly_cap_usd: 1 }, TASKS);
      let calls = 0;
      const fetchImpl = hook(() => {
        calls++;
        saveSettings(db, { enabled: false }, TASKS); // the owner turns it off mid-call
        return '{"title":"x","summary_md":"no citation"}';
      });
      const r = await openRouterRun(db, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl, force: true });
      expect(calls).toBe(1); // no retry, no second item
      expect(r.stopped).toBe('turned off');
    });

    it('failed items at the head of the queue do not keep later work from it', async () => {
      clearPriceCache();
      const { db } = makeDeps();
      const sealKey = randomBytes(32);
      saveKey(db, sealKey, KEY);
      const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Launch moved to May.', originKind: 'owner', reviewState: 'confirmed' });
      const failed = [createWorkItem(db, 'summarize', [rec]), createWorkItem(db, 'summarize', [rec]), createWorkItem(db, 'summarize', [rec])];
      const fresh = createWorkItem(db, 'summarize', [rec]);
      for (const w of failed) {
        for (let i = 0; i < 3; i++) db.prepare("INSERT INTO openrouter_calls (id, at, month, task, work_id, model, reserved_usd, cost_usd, outcome) VALUES (?, ?, ?, 'summarize', ?, ?, 0, 0, 'rejected')").run(`orc_${w}_${i}`, new Date().toISOString(), new Date().toISOString().slice(0, 7), w, MODEL);
      }
      saveSettings(db, { enabled: true, default_model: MODEL, monthly_cap_usd: 1 }, TASKS);
      const good = JSON.stringify({ title: 'Plan', summary_md: `- Launch moved to May. [${rec}]`, quotes: [{ record_id: rec, text: 'Launch moved to May.' }] });
      const r = await openRouterRun(db, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl: hook(() => good), force: true });
      expect(r.accepted).toBe(1);
      expect((db.prepare('SELECT status FROM work_items WHERE id = ?').get(fresh) as { status: string }).status).toBe('done');
    });
  });
});

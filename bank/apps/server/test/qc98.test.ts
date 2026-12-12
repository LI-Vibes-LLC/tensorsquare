import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { checkTriggers, createTrigger } from '../src/triggers.js';
import { createWorkItem } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

describe('QC round 98', () => {
  it('overlapping trigger checks call a webhook once within its cooldown', async () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    const p = createPrincipal(db, { kind: 'assistant', name: 'Claude Code' });
    createTrigger(db, key, { name: 'A', url: 'https://a.example.net/h', principal_id: p.id });
    createTrigger(db, key, { name: 'B', url: 'https://b.example.net/h', principal_id: p.id });
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan notes.', originKind: 'owner', reviewState: 'confirmed' });
    createWorkItem(db, 'summarize', [rec]);
    const calls: string[] = [];
    const impl = (async (input: string | URL | Request) => {
      calls.push(new URL(String(input)).host);
      await new Promise((r) => setTimeout(r, 50)); // slow webhooks
      return new Response('ok');
    }) as typeof fetch;
    const opts = { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, fetchImpl: impl };
    await Promise.all([checkTriggers(db, opts), checkTriggers(db, opts)]);
    await checkTriggers(db, opts);
    expect(calls.sort()).toEqual(['a.example.net', 'b.example.net']);
  });
});
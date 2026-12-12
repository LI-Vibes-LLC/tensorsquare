import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanEvent } from '../src/backup/export.js';
import { setSetting } from '../src/db.js';
import { presenceSettings } from '../src/presence/presence.js';
import { ANSWERS } from '../src/uploads.js';
import { harness, type Harness } from './helpers.js';

// QC56: the third B17 round (and the QC55 re-checks).

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

describe('QC56', () => {
  it('QC56-1: an event is screened by key as well as by value, its names too', () => {
    const counter = { n: 0 };
    const out = JSON.stringify(cleanEvent({ seq: 1, type: 'x', payload: { password: 'hunter2hunter2', nested: { token: { value: 'abcdefgh12345678' } }, [`ghp_${'A1b2C3d4E5'.repeat(3)}abcdef`]: 1 } }, counter));
    expect(out).not.toContain('hunter2hunter2');
    expect(out).not.toContain('abcdefgh12345678');
    expect(out).not.toContain('ghp_');
    expect(counter.n).toBeGreaterThan(0);
  });

  it('QC56-2: with no room to send its answer, an inbox call marks nothing read', async () => {
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    await h.api('POST', '/api/v1/threads', { to: [fable.id], text: 'Hello there' });
    const f = await h.mcp(fable.key);
    const keep = { ...ANSWERS };
    try {
      ANSWERS.total = 2_000;
      const busy = await h.tool(f, 'square_inbox');
      expect(busy.error).toBe('RATE_LIMITED');
    } finally {
      Object.assign(ANSWERS, keep);
    }
    const items = (await h.tool(f, 'square_inbox')).items as { text: string }[];
    expect(items.map((i) => i.text)).toEqual(['Hello there']);
  });

  it('QC56-3: text that would grow past its base64 as JSON is sent as base64, and recorded as read', async () => {
    const builder = await h.addAgent({ name: 'Builder', vendor: 'anthropic' });
    const checker = await h.addAgent({ name: 'Checker', vendor: 'openai' });
    const w = (await h.api('POST', '/api/v1/work', { title: 'T', goal: 'G', criteria: ['x'], assignee_id: builder.id, reviewer_id: checker.id })).body.work as { id: string };
    const b = await h.mcp(builder.key);
    await h.tool(b, 'square_work_start', { work_id: w.id });
    const put = await h.tool(b, 'square_artifact_put', { work_id: w.id, name: 'odd.txt', media_type: 'text/plain', base64: Buffer.from('\u0001'.repeat(3000)).toString('base64') });
    expect(put.error, put.message).toBeUndefined();
    const vid = (put.version as { id: string }).id;
    const got = await h.tool(await h.mcp(checker.key), 'square_artifact_get', { version_id: vid });
    expect(got.error, got.message).toBeUndefined();
    expect(typeof got.base64).toBe('string');
    expect(h.sq.db.prepare('SELECT 1 FROM artifact_reads WHERE version_id = ? AND principal_id = ?').get(vid, checker.id)).toBeDefined();
  });

  it('QC56-4: removing one link never rechecks the links that stay', async () => {
    const set = await h.api('PUT', '/api/v1/presence', { mode: 'discoverable', profile: { links: { value: [{ label: 'Site', url: 'https://example.com' }, { label: 'Blog', url: 'https://example.org' }], chip: 'public' } } });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const stored = presenceSettings(h.sq);
    const links = (stored.profile as unknown as { links: { value: { label: string; url: string }[] } }).links;
    links.value[0]!.label = 'Cookie: session=4f9d8a7b6c5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c';
    setSetting(h.sq.db, 'presence', JSON.stringify(stored));
    const fewer = JSON.parse(JSON.stringify(stored)) as typeof stored;
    (fewer.profile as unknown as { links: { value: unknown[] } }).links.value.pop();
    const r = await h.api('PUT', '/api/v1/presence', { ...fewer, mode: 'stealth' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });
});

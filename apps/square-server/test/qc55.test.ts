import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LIST } from '../src/a2a/server.js';
import { clean } from '../src/backup/export.js';
import { setSetting } from '../src/db.js';
import { presenceSettings } from '../src/presence/presence.js';
import { harness, type Harness } from './helpers.js';

// QC55: the second B17 round (and the QC54 re-checks).

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

const COOKIE = 'Cookie: session=4f9d8a7b6c5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c';

describe('QC55', () => {
  it('QC55-1: a work export leaves out artifact bytes holding a credential, and screens the rest', async () => {
    const builder = await h.addAgent({ name: 'Builder', vendor: 'anthropic' });
    const checker = await h.addAgent({ name: 'Checker', vendor: 'openai' });
    const w = (await h.api('POST', '/api/v1/work', { title: 'T', goal: 'G', criteria: ['x'], assignee_id: builder.id, reviewer_id: checker.id })).body.work as { id: string };
    const b = await h.mcp(builder.key);
    await h.tool(b, 'square_work_start', { work_id: w.id });
    // A file the Square can't read as text, with a key inside.
    const put = await h.tool(b, 'square_artifact_put', { work_id: w.id, name: 'shot.png', media_type: 'image/png', base64: Buffer.from(`\x89PNG fake ghp_${'A1b2C3d4E5'.repeat(3)}abcdef end`).toString('base64') });
    expect(put.error, put.message).toBeUndefined();
    const ex = await h.api('GET', `/api/v1/work/${w.id}/export`);
    expect(ex.status).toBe(200);
    const content = ex.body.content as { omitted?: string; base64?: string }[];
    expect(content.some((c) => typeof c.omitted === 'string')).toBe(true);
    expect(content.every((c) => !c.base64 || !Buffer.from(c.base64, 'base64').toString('latin1').includes('ghp_'))).toBe(true);
  });

  it('QC55-2: hiding a field saved before the detector grew is never refused', async () => {
    await h.api('PUT', '/api/v1/presence', { mode: 'discoverable', profile: { who: { value: 'Builds engines', chip: 'public' } } });
    const stored = presenceSettings(h.sq);
    stored.profile.who.value = 'db at postgres://admin:Sup3rS3cretPassw0rd@db.example.com/app';
    setSetting(h.sq.db, 'presence', JSON.stringify(stored));
    const hidden = { ...stored, profile: { ...stored.profile, who: { ...stored.profile.who, chip: 'only_me' } } };
    const r = await h.api('PUT', '/api/v1/presence', hidden);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(presenceSettings(h.sq).profile.who.chip).toBe('only_me');
  });

  it('QC55-3: a JSON value kept as text stays valid JSON once redacted', () => {
    const counter = { n: 0 };
    const out = clean(JSON.stringify({ questions: [`Explain ${COOKIE}`], every: 'weekly' }), counter) as string;
    const back = JSON.parse(out) as { questions: string[]; every: string };
    expect(back.every).toBe('weekly');
    expect(out).not.toContain('4f9d8a7b6c5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c');
    expect(counter.n).toBeGreaterThan(0);
  });

  it('QC55-4: a task listing too large for one answer returns what fits and collects only those answers', async () => {
    const builder = await h.addAgent({ name: 'Builder', vendor: 'openai' });
    const friend = await h.addAgent({ name: 'Friend', vendor: 'openai' });
    await h.api('PUT', '/api/v1/mediation', { from_id: builder.id, to_id: friend.id, mode: 'pass_through' });
    const f = await h.mcp(friend.key);
    const b = await h.mcp(builder.key);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(((await h.tool(f, 'square_ask', { to: ['Builder'], text: `q${i}` })).requests as { id: string }[])[0]!.id);
    await h.tool(b, 'square_inbox');
    for (const id of ids) await h.tool(b, 'square_reply', { request_id: id, text: `answer ${'x'.repeat(2000)}` });
    const keep = LIST.bytes;
    try {
      LIST.bytes = 3000;
      const page = await h.a2a(friend.key, builder.id, 'ListTasks', { historyLength: 1 });
      expect(page.body.error).toBeUndefined();
      expect(page.body.result.tasks.map((t: { status: { state: string } }) => t.status.state)).toEqual(['TASK_STATE_COMPLETED']);
      expect(page.body.result.nextPageToken).not.toBe('');
      // The answers not returned are still waiting.
      const items = (await h.tool(f, 'square_inbox')).items as { text: string }[];
      expect(items.length).toBe(2);
    } finally {
      LIST.bytes = keep;
    }
  });
});

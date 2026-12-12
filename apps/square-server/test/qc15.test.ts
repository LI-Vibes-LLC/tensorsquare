import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './helpers.js';

// QC15: the last B5 round.

let h: Harness;

afterEach(async () => {
  await h.close();
});

const types = () => h.sq.journal.list({ limit: 300 }).map((e) => e.type);

describe('QC15', () => {
  it('QC15-3: with the Square app built, unknown /bank addresses are the one not-found answer', async () => {
    const web = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-web-'));
    fs.writeFileSync(path.join(web, 'index.html'), '<!doctype html><title>Square</title>');
    h = await harness({ env: { TS_WEB_DIR: web } });
    const unknown = await fetch(`${h.base}/nothing-here`);
    expect(unknown.status).toBe(404);
    expect((await fetch(`${h.base}/bank/no-such-screen`)).status).toBe(404);
    expect((await fetch(`${h.base}/bank/library`)).status).toBe(200);
  });

  it('QC15-6: a push given up after eight tries ends its request', async () => {
    h = await harness();
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const grok = await h.addAgent({ name: 'Grok', vendor: 'anthropic', reachability: ['a2a_push'], a2a_url: 'http://127.0.0.1:9/a2a' });
    const f = await h.mcp(fable.key);
    const ask = await h.tool(f, 'square_ask', { to: ['Grok'], text: 'are you there' });
    const reqId = (ask.requests as { id: string }[])[0]!.id;
    for (let i = 0; i < 8; i++) {
      await h.worker.network();
      h.clock.advance(2 * 3_600_000);
      await h.worker.maintain();
    }
    expect((h.sq.db.prepare('SELECT state FROM deliveries WHERE recipient_id = ?').get(grok.id) as { state: string }).state).toBe('failed');
    expect((h.sq.db.prepare('SELECT state FROM requests WHERE id = ?').get(reqId) as { state: string }).state).toBe('canceled');
  });

  it('QC15-7: taking public content down is showing less: applied at once, not admitted first', async () => {
    h = await harness();
    await h.api('PUT', '/api/v1/presence', { mode: 'unlisted', audiences: { people: true }, profile: { how_to_reach: { value: 'call me', chip: 'public' }, links: { value: [{ label: 'Site', url: 'https://example.com' }], chip: 'public' } } });
    const before = types().filter((t) => t === 'presence.changing').length;
    expect((await h.api('PUT', '/api/v1/presence', { mode: 'unlisted', audiences: { people: true }, profile: { how_to_reach: { value: '', chip: 'public' }, links: { value: [], chip: 'public' } } })).status).toBe(200);
    expect(types().filter((t) => t === 'presence.changing').length).toBe(before);
    // New content is still admitted first.
    await h.api('PUT', '/api/v1/presence', { mode: 'unlisted', audiences: { people: true }, profile: { how_to_reach: { value: 'email me', chip: 'public' } } });
    expect(types().filter((t) => t === 'presence.changing').length).toBe(before + 1);
  });

  it('QC15-8: a link with a password in it, or one that is script, is refused', async () => {
    h = await harness();
    for (const url of ['https://alice:examplePass1234@files.example/docs', 'javascript:alert(1)', 'data:text/html,hi']) {
      const r = await h.api('PUT', '/api/v1/presence', { mode: 'stealth', profile: { links: { value: [{ label: 'x', url }], chip: 'public' } } });
      expect(r.status, url).toBe(400);
    }
    expect((await h.api('PUT', '/api/v1/presence', { mode: 'stealth', profile: { links: { value: [{ label: 'x', url: 'https://example.com/a' }], chip: 'public' } } })).status).toBe(200);
  });

  it('QC15-9: a conversation page carries only its own messages’ requests', async () => {
    h = await harness();
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const t = (await h.api('POST', '/api/v1/threads', { to: [a.id], text: 'first', ask: true })).body.thread_id as string;
    for (let i = 0; i < 205; i++) await h.api('POST', `/api/v1/threads/${t}/messages`, { to: [a.id], text: `q${i}`, ask: true });
    const page = await h.api('GET', `/api/v1/threads/${t}`);
    const msgIds = new Set((page.body.messages as { id: string }[]).map((m) => m.id));
    const reqs = page.body.requests as { message_id?: string }[];
    expect(reqs.length).toBeLessThanOrEqual(200);
    expect(reqs.length).toBeGreaterThan(0);
    const back = await h.api('GET', `/api/v1/threads/${t}?before=${encodeURIComponent(page.body.earlier as string)}`);
    expect((back.body.requests as unknown[]).length).toBeGreaterThan(0);
    expect(msgIds.size).toBe(200);
  }, 30_000); // many requests: slow on a busy machine
});

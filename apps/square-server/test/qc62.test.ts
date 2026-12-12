import express from 'express';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { scrubDeep } from '../src/connections/egress.js';
import { harness, type Harness } from './helpers.js';

// QC62: the sixth extra round (connections and egress, and the QC61 re-checks). QC62-4 and QC62-6 are in b16.test.ts.

let h: Harness;
let srv: http.Server;
let base = '';
let onModels: () => void = () => undefined;

beforeEach(async () => {
  onModels = () => undefined;
  const app = express();
  app.get('/v1/models', (_req, res) => {
    onModels();
    res.json({ data: [{ id: 'm1' }] });
  });
  srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  h = await harness();
});

afterEach(async () => {
  await h.close();
  await new Promise((r) => srv.close(r));
});

describe('QC62', () => {
  it('QC62-2: a cookie credential’s values are scrubbed one by one', () => {
    const out = scrubDeep({ cookies: { session: 'Q7p9x3Lm4n2R8v6T' }, other: 'ok' }, ['session=Q7p9x3Lm4n2R8v6T; theme=dark']);
    expect(JSON.stringify(out)).not.toContain('Q7p9x3Lm4n2R8v6T');
    expect(out.other).toBe('ok');
  });

  it('QC62-5: a credential entered while a test runs is never turned on by that test', async () => {
    const r = await h.api('POST', '/api/v1/connections', { provider: 'model', name: 'Engines', config: { base_url: `${base}/v1`, models: ['m1'], budget: { calls_per_day: 10, tokens_per_day: 100_000, max_tokens_per_call: 400 } }, capabilities: { call: 'on' }, agents: [] });
    const id = (r.body.connection as { id: string }).id;
    const enter = async (value: string) => {
      const link = await h.api('POST', `/api/v1/connections/${id}/secret-link`, { name: 'api_key' });
      await h.api('POST', '/api/v1/secret-entry', { token: new URL(link.body.url as string).hash.slice(1), value });
    };
    await enter('sk-test-0123456789abcdef');
    onModels = () => {
      onModels = () => undefined;
      h.sq.vault.put(id, 'api_key', 'sk-other-0123456789abcdef');
    };
    const t = await h.api('POST', `/api/v1/connections/${id}/test`);
    expect(t.status, JSON.stringify(t.body)).toBe(200);
    expect((t.body.connection as { status: string }).status).not.toBe('connected');
  });

  it('QC63-1: cookie values are scrubbed unquoted, and a cookie value too short to scrub is refused', async () => {
    const out = scrubDeep({ note: 'accepted Q7p9x3Lm4n2R8v6T today' }, ['session="Q7p9x3Lm4n2R8v6T"']);
    expect(JSON.stringify(out)).not.toContain('Q7p9x3Lm4n2R8v6T');
    const r = await h.api('POST', '/api/v1/connections', { provider: 'api', name: 'Shop', config: { base_url: `${base}/api`, auth_header: 'cookie', targets: [{ name: 'docs', path_prefix: '/docs' }] }, capabilities: { read: 'on' }, agents: [] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const id = (r.body.connection as { id: string }).id;
    const link = await h.api('POST', `/api/v1/connections/${id}/secret-link`, { name: (r.body.connection as { secrets: { name: string }[] }).secrets[0]!.name });
    const entered = await h.api('POST', '/api/v1/secret-entry', { token: new URL(link.body.url as string).hash.slice(1), value: 'session=V7m4Q2x; theme=darkmode1' });
    expect(entered.status).toBe(400);
  });
});

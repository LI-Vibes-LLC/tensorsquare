import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UPLOADS } from '../src/uploads.js';
import { harness, type Harness } from './helpers.js';

// QC40: B12's second round.

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

describe('QC40', () => {
  it('QC40-2: bodies read without a credential share one bound', async () => {
    const hung = Array.from({ length: UPLOADS.perCaller }, () => {
      const req = http.request(`${h.base}/api/public/join`, { method: 'POST', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' } });
      req.on('error', () => undefined);
      req.write('{"code":');
      return req;
    });
    await new Promise((r) => setTimeout(r, 200));
    // Another public route, the same bound.
    const more = await fetch(`${h.base}/api/v1/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: h.base }, body: '{"password":"x","code":"1"}' });
    expect(more.status).toBe(503);
    for (const r of hung) r.destroy();
  });

  it('QC40-3: a compressed body is refused, not decoded', async () => {
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const r = await fetch(`${h.base}/a2a/agents/${fable.id}`, { method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', authorization: `Bearer ${fable.key}` }, body: gzipSync(Buffer.from('{"jsonrpc":"2.0","id":1,"method":"ListTasks"}')) });
    expect(r.status).toBe(415);
  });
});

import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UPLOADS } from '../src/uploads.js';
import { harness, type Harness } from './helpers.js';

// QC39: B12's first round (and QC38's fixes).

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

function hanging(method: string, p: string, headers: Record<string, string>): http.ClientRequest {
  const req = http.request(`${h.base}${p}`, { method, headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked', ...headers } });
  req.on('error', () => undefined);
  req.write('{"jsonrpc":"2.0",');
  return req;
}

describe('QC39', () => {
  it('QC39-1: a GET carrying a body is bounded like any upload', async () => {
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const hung = Array.from({ length: UPLOADS.perCaller }, () => hanging('GET', '/mcp', { authorization: `Bearer ${fable.key}`, accept: 'application/json, text/event-stream' }));
    await new Promise((r) => setTimeout(r, 200));
    const more = await new Promise<number>((resolve) => {
      const req = http.request(`${h.base}/mcp`, { method: 'GET', headers: { authorization: `Bearer ${fable.key}`, 'content-type': 'application/json', 'content-length': '2', accept: 'application/json, text/event-stream' } }, (res) => {
        resolve(res.statusCode ?? 0);
        res.resume();
      });
      req.on('error', () => resolve(0));
      req.end('{}');
    });
    expect(more).toBe(503);
    for (const r of hung) r.destroy();
  });

  it('QC39-2: an A2A call whose agent is disabled while its body is on the way is refused', async () => {
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    const grok = await h.addAgent({ name: 'Grok Bot', vendor: 'xai', reachability: ['pull'] });
    const done = new Promise<number>((resolve) => {
      const req = http.request(`${h.base}/a2a/agents/${grok.id}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${fable.key}`, 'transfer-encoding': 'chunked' } }, (res) => {
        resolve(res.statusCode ?? 0);
        res.resume();
      });
      req.on('error', () => resolve(0));
      req.write('{"jsonrpc":"2.0","id":1,"method":"SendMessage",');
      setTimeout(async () => {
        await h.api('PATCH', `/api/v1/agents/${fable.id}`, { status: 'disabled' });
        req.end('"params":{"message":{"messageId":"m1","role":"ROLE_USER","parts":[{"text":"hello"}]},"configuration":{"returnImmediately":true}}}');
      }, 100);
    });
    expect(await done).toBe(401);
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n).toBe(0);
  });

  it('QC39-4: a Road request without a signature from a known Square is refused before its body is read', async () => {
    const r1 = await fetch(`${h.base}/road/v1/messages`, { method: 'POST', body: 'x'.repeat(400_000) });
    expect(r1.status).toBe(401);
    const r2 = await fetch(`${h.base}/road/v1/messages`, {
      method: 'POST',
      headers: { 'signature-input': `sig1=("@method" "@target-uri" "content-digest");created=1;nonce="aaaaaaaaaaaaaaaa";keyid="ed25519:${'A'.repeat(43)}";alg="ed25519"`, signature: 'sig1=:AA==:', 'content-digest': 'sha-256=:AA==:' },
      body: '{}',
    });
    expect(r2.status).toBe(401);
  });
});

describe('QC41-3', () => {
  it('a body sent in more pieces than any client sends is cut off', async () => {
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const ended = await new Promise<string>((resolve) => {
      const req = http.request(`${h.base}/a2a/agents/${fable.id}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${fable.key}`, 'transfer-encoding': 'chunked' } }, (r) => {
        resolve(`status ${r.statusCode}`);
        r.resume();
      });
      req.on('error', () => resolve('closed'));
      // One piece per turn (the client merges writes made in the same turn).
      let i = 0;
      const step = () => {
        if (req.destroyed) return;
        if (i++ >= UPLOADS.maxPieces + 500) return void req.end('{}');
        req.write(' ');
        setImmediate(step);
      };
      step();
    });
    expect(ended).toBe('closed');
  });
});

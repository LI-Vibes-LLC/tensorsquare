import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEmbedServer, LIMITS, type Model } from '../src/server.js';

// tensor-embed (B11): prefixes added once, shapes checked, one batch at a time, bounded queue, nothing kept.

let server: http.Server;
let base = '';
let seen: string[][] = [];
let gate: Promise<void> | null = null;

const fake: Model = {
  model: 'nomic-ai/nomic-embed-text-v1.5',
  dims: 4,
  async run(texts) {
    seen.push(texts);
    if (gate) await gate;
    return texts.map((t) => Float32Array.from([t.length, 1, 2, 3]));
  },
};

beforeEach(async () => {
  seen = [];
  gate = null;
  server = createEmbedServer(fake);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const post = async (body: unknown) => {
  const r = await fetch(`${base}/embed`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};
const decode = (b64: string) => Array.from(new Float32Array(new Uint8Array(Buffer.from(b64, 'base64')).buffer));

describe('B11: tensor-embed', () => {
  it('tells its model and embeds documents and queries with the model’s own prefixes', async () => {
    expect(await (await fetch(`${base}/info`)).json()).toMatchObject({ model: 'nomic-ai/nomic-embed-text-v1.5', dims: 4 });
    const d = await post({ kind: 'document', texts: ['ab', 'cde'] });
    expect(d.status).toBe(200);
    expect(seen[0]).toEqual(['search_document: ab', 'search_document: cde']);
    expect((d.body.vectors as string[]).map(decode)).toEqual([
      ['search_document: ab'.length, 1, 2, 3],
      ['search_document: cde'.length, 1, 2, 3],
    ]);
    const q = await post({ kind: 'query', texts: ['where'] });
    expect(seen[1]).toEqual(['search_query: where']);
    expect(q.body.dims).toBe(4);
  });

  it('QC36-1: a body that is valid JSON but no object is refused, and the service lives on', async () => {
    for (const raw of ['null', '[]', '7', '"x"']) {
      const r = await fetch(`${base}/embed`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
      expect(r.status).toBe(400);
    }
    expect((await post({ kind: 'query', texts: ['still here'] })).status).toBe(200);
  });

  it('QC36-2: bodies being read at once are bounded', async () => {
    const hang = Array.from({ length: LIMITS.uploads }, () => {
      const req = http.request(`${base}/embed`, { method: 'POST', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' } });
      req.on('error', () => undefined);
      req.write('{"kind":"query",');
      return req;
    });
    await new Promise((r) => setTimeout(r, 200));
    expect((await post({ kind: 'query', texts: ['one more'] })).status).toBe(503);
    for (const req of hang) req.destroy();
    await new Promise((r) => setTimeout(r, 200));
    expect((await post({ kind: 'query', texts: ['now'] })).status).toBe(200);
  });

  it('QC37-2: a body trickled in byte by byte is still cut off at its deadline', async () => {
    const was = LIMITS.uploadMs;
    LIMITS.uploadMs = 400;
    try {
      const closed = new Promise<boolean>((resolve) => {
        const req = http.request(`${base}/embed`, { method: 'POST', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' } });
        req.on('error', () => resolve(true));
        req.on('response', () => resolve(true));
        const t = setInterval(() => req.write(' '), 100);
        setTimeout(() => {
          clearInterval(t);
          resolve(false);
        }, 1500);
      });
      expect(await closed).toBe(true);
    } finally {
      LIMITS.uploadMs = was;
    }
  });

  it('refuses what it shouldn’t take', async () => {
    expect((await post({ kind: 'other', texts: ['a'] })).status).toBe(400);
    expect((await post({ kind: 'query', texts: ['a', 'b'] })).status).toBe(400);
    expect((await post({ kind: 'document', texts: Array(LIMITS.texts + 1).fill('a') })).status).toBe(400);
    expect((await post({ kind: 'document', texts: ['x'.repeat(LIMITS.chars + 1)] })).status).toBe(400);
    expect((await post({ kind: 'document', texts: [7] })).status).toBe(400);
    expect((await fetch(`${base}/anything`)).status).toBe(404);
    expect(seen).toHaveLength(0);
  });

  it('runs one batch at a time and says busy past its queue', async () => {
    let open!: () => void;
    gate = new Promise((r) => (open = r));
    const first = post({ kind: 'query', texts: ['one'] });
    const second = post({ kind: 'query', texts: ['two'] });
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).toHaveLength(1);
    const many = Array.from({ length: LIMITS.queue }, () => post({ kind: 'query', texts: ['x'] }));
    await new Promise((r) => setTimeout(r, 300));
    expect((await post({ kind: 'query', texts: ['late'] })).status).toBe(503);
    open();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect((await Promise.all(many)).filter((r) => r.status === 200).length).toBeGreaterThan(0);
  });
});

describe('QC41-3: a body in tiny pieces', () => {
  it('is read whole into one buffer, and answered', async () => {
    const res = await new Promise<number>((resolve) => {
      const req = http.request(`${base}/embed`, { method: 'POST', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' } }, (r) => {
        resolve(r.statusCode ?? 0);
        r.resume();
      });
      req.on('error', () => resolve(0));
      for (const ch of JSON.stringify({ kind: 'query', texts: ['piece by piece'] })) req.write(ch);
      req.end();
    });
    expect(res).toBe(200);
  });
});

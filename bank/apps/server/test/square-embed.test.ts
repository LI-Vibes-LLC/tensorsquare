import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { remoteEmbedder, squareEmbedUrl } from '../src/square/embed.js';

// TensorSquare fork (docs/fork-ledger.md): the Bank's client for the host's shared embedder (tensor-embed).

let server: http.Server | null = null;

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server!.close(r));
    server = null;
  }
});

const vec = (xs: number[]) => Buffer.from(Float32Array.from(xs).buffer).toString('base64');

async function fakeEmbedder(model = 'nomic-ai/nomic-embed-text-v1.5'): Promise<{ base: string; calls: { kind: string; texts: string[] }[]; setModel: (m: string) => void }> {
  const calls: { kind: string; texts: string[] }[] = [];
  let current = model;
  server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/info') return void res.end(JSON.stringify({ model: current, dims: 3 }));
      const body = JSON.parse(b) as { kind: string; texts: string[] };
      calls.push(body);
      res.end(JSON.stringify({ model: current, dims: 3, vectors: body.texts.map((t) => vec([t.length, 0, 1])) }));
    });
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, calls, setModel: (m) => (current = m) };
}

describe('TensorSquare fork: the shared embedder', () => {
  it('takes the model from the embedder and sends plain text in batches of at most 16', async () => {
    const f = await fakeEmbedder();
    const e = await remoteEmbedder(f.base);
    expect(e.model).toBe('nomic-ai/nomic-embed-text-v1.5');
    expect(e.dims).toBe(3);
    const docs = await e.embedDocuments(Array.from({ length: 20 }, (_, i) => `doc ${i}`));
    expect(docs).toHaveLength(20);
    expect(Array.from(docs[0]!)).toEqual([5, 0, 1]);
    expect(f.calls.map((c) => c.texts.length)).toEqual([16, 4]);
    expect(f.calls[0]!.kind).toBe('document');
    expect(Array.from(await e.embedQuery('hello'))).toEqual([5, 0, 1]);
    expect(f.calls.at(-1)).toEqual({ kind: 'query', texts: ['hello'] });
  });

  it('waits for an embedder that isn’t up yet', async () => {
    let tries = 0;
    const port = await new Promise<number>((r) => {
      const s = http.createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = (s.address() as AddressInfo).port;
        s.close(() => r(p));
      });
    });
    const sleep = async () => {
      tries++;
      if (tries === 2) {
        server = http.createServer((_req, res) => res.end(JSON.stringify({ model: 'm', dims: 2 })));
        await new Promise<void>((r) => server!.listen(port, '127.0.0.1', r));
      }
    };
    const e = await remoteEmbedder(`http://127.0.0.1:${port}`, { sleep });
    expect(e.model).toBe('m');
    expect(tries).toBe(2);
  });

  it('refuses vectors from a different model behind the same address', async () => {
    const f = await fakeEmbedder();
    const e = await remoteEmbedder(f.base);
    f.setModel('another-model');
    await expect(e.embedQuery('x')).rejects.toThrow(/changed its model/);
  });

  it('is loopback only, and off without TB_EMBED_URL or outside Square mode (QC-ab4-19)', () => {
    expect(squareEmbedUrl({})).toBeNull();
    expect(squareEmbedUrl({ TB_SQUARE_MODE: '1', TB_EMBED_URL: 'http://127.0.0.1:7401/' })).toBe('http://127.0.0.1:7401');
    expect(() => squareEmbedUrl({ TB_SQUARE_MODE: '1', TB_EMBED_URL: 'http://embed.example.com' })).toThrow(/loopback/);
  });
});

describe('TensorSquare fork: an embedder that fails a query (QC36-4)', () => {
  it('gives no meaning matches rather than an error, so keyword search still answers', async () => {
    const { VectorIndex } = await import('../src/vectors/index.js');
    const { fakeEmbedder, makeDeps } = await import('./helpers.js');
    const deps = makeDeps();
    const e = fakeEmbedder();
    const vectors = new VectorIndex(deps.db, { vectorMinSim: 0.3 });
    await vectors.start(async () => ({ ...e, embedQuery: async () => Promise.reject(new Error('the shared embedder answered 503')) }), { background: false });
    expect(vectors.state).toBe('ready');
    expect(await vectors.nearest('anything')).toEqual([]);
    expect(await vectors.queryVector('anything')).toBeNull();
  });
});

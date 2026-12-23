// The connection to T3 Code itself: what a line can do to a question and its answer, and what is then known. A made-up server on this computer only.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { T3Client, T3Error } from '../src/t3client.ts';

type On = (req: http.IncomingMessage, res: http.ServerResponse, id: number, body: any) => void;
async function server(t: TestContext, on: On): Promise<{ base: string; heard: http.IncomingMessage[]; lines: Set<unknown> }> {
  const heard: http.IncomingMessage[] = [], lines = new Set<unknown>();
  const s = http.createServer(async (req, res) => {
    let b = '';
    for await (const c of req) b += c;
    heard.push(req);
    lines.add(req.socket);
    const m = JSON.parse(b || '{}');
    if (m.method === 'initialize') return void res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's1' }).end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }));
    if (m.id === undefined) return void res.writeHead(202).end();
    on(req, res, m.id, m);
  });
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
  t.after(() => { s.closeAllConnections(); s.close(); });
  return { base: `http://127.0.0.1:${(s.address() as any).port}`, heard, lines };
}
const answer = (id: number, text: string) => JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], structuredContent: { text } } });
const failed = async (p: Promise<unknown>): Promise<T3Error> => p.then(() => assert.fail('it did not fail'), (e) => { assert.ok(e instanceof T3Error, String(e)); return e; });

test('plain, packed, or as an event stream: the same answer, letter for letter', async (t) => {
  const say = 'Grüße, “ça va” 🚚 '.repeat(400), s = await server(t, (_, res, id, m) => {
    const how = m.params.name, raw = Buffer.from(how === 'events' ? `event: message\ndata: ${answer(id, say)}\n\n` : answer(id, say));
    res.writeHead(200, { 'content-type': how === 'events' ? 'text/event-stream' : 'application/json', ...(how === 'br' ? { 'content-encoding': 'br' } : how === 'gzip' ? { 'content-encoding': 'gzip' } : {}) });
    res.end(how === 'br' ? zlib.brotliCompressSync(raw) : how === 'gzip' ? zlib.gzipSync(raw) : raw);
  }), c = new T3Client(s.base, 'secret-1');
  for (const how of ['plain', 'br', 'gzip', 'events']) assert.equal((await c.tool(how)).text, say, how);
  assert.equal(s.lines.size, 1, 'one connection for all of them');
  assert.ok(s.heard.every((r) => r.headers.authorization === 'Bearer secret-1') && s.heard.at(-1)!.headers['mcp-session-id'] === 's1');
});

test('an answer that breaks off, or comes too late, may have done its work; a door that is shut has not', async (t) => {
  const s = await server(t, (_, res, id, m) => {
    if (m.params.name === 'late') return;
    if (m.params.name === 'cut') return void res.destroy();
    const raw = answer(id, 'x'.repeat(5000));
    res.writeHead(200, { 'content-type': 'application/json', ...(m.params.name === 'half' ? { 'content-length': raw.length } : {}) });
    res.write(raw.slice(0, 2000));
    setTimeout(() => res.destroy(), 20);
  }), c = new T3Client(s.base, 'x');
  for (const how of ['half', 'open', 'cut']) { const e = await failed(c.tool(how)); assert.deepEqual([e.kind, e.unsure], ['offline', true], how); }
  const late = await failed(c.tool('late', {}, 150));
  assert.deepEqual([late.kind, late.unsure], ['offline', true]);
  assert.match(late.message, /timed out/);
  const shut = await failed(new T3Client('http://127.0.0.1:9', 'x').tool('a'));
  assert.deepEqual([shut.kind, shut.unsure], ['offline', false]);
});

test('the sign-in never goes anywhere else: a redirect is not followed', async (t) => {
  let there = 0;
  const other = http.createServer((_, res) => { there++; res.end('{}'); });
  await new Promise<void>((ok) => other.listen(0, '127.0.0.1', ok));
  t.after(() => void other.close());
  const s = await server(t, (_, res) => void res.writeHead(307, { location: `http://127.0.0.1:${(other.address() as any).port}/mcp` }).end());
  assert.equal((await failed(new T3Client(s.base, 'secret-2').tool('a'))).kind, 'offline');
  assert.equal(there, 0);
});

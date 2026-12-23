// The app's one way out to other computers: packed answers, moved addresses, cut lines, and that Node's heavy fetch library stays out of memory.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import zlib from 'node:zlib';
import { web } from '../src/core/web.ts';

const soon = () => AbortSignal.timeout(3000), long = 'Words that are said again and again. '.repeat(2000);
async function server(t: TestContext, on: http.RequestListener): Promise<string> {
  const s = http.createServer(on);
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
  t.after(() => { s.closeAllConnections(); s.close(); });
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

test('an answer is read whole, packed or not, and what was asked arrives', async (t) => {
  const got: any[] = [], at = await server(t, (req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; }).on('end', () => {
      got.push({ method: req.method, body: b, key: req.headers.authorization });
      const how = req.url!.slice(1), pack = how === 'br' ? zlib.brotliCompressSync : how === 'gzip' ? zlib.gzipSync : (x: string) => Buffer.from(x);
      res.writeHead(how === 'none' ? 404 : 200, { 'X-Said': 'yes', ...(how === 'br' || how === 'gzip' ? { 'content-encoding': how } : {}) }).end(pack(JSON.stringify({ long })));
    });
  });
  for (const how of ['br', 'gzip', 'plain']) assert.equal((await (await web(`${at}/${how}`, { signal: soon() })).json()).long, long, how);
  const r = await web(`${at}/none`, { method: 'POST', body: '{"é":1}', headers: { authorization: 'Bearer k' }, signal: soon() });
  assert.deepEqual([r.status, r.ok, r.headers.get('x-said'), r.headers.has('X-Said'), r.headers.get('other')], [404, false, 'yes', true, null]);
  assert.deepEqual(got.at(-1), { method: 'POST', body: '{"é":1}', key: 'Bearer k' });
});

test('an answer with nothing in it is empty, also when it says how it is packed, and one that nobody reads harms nobody', async (t) => {
  const at = await server(t, (req, res) => {
    const [, status, how, body] = req.url!.split('/');
    res.writeHead(Number(status), { 'content-encoding': how!, ...(Number(status) === 302 ? { location: '/200/gzip/x' } : {}), ...(body === 'none' ? { 'content-length': 0 } : {}) });
    res.end(body === 'broken' ? 'this is not packed at all' : body === 'x' ? zlib.gzipSync('there') : undefined);
  });
  for (const p of ['/304/gzip', '/304/br', '/204/gzip', '/200/gzip/none', '/500/br/none']) assert.equal(await (await web(at + p, { signal: soon() })).text(), '', p);
  assert.equal(await (await web(`${at}/302/gzip`, { signal: soon() })).text(), 'there');
  assert.equal((await web(`${at}/302/gzip`, { signal: AbortSignal.timeout(60), redirect: 'manual' })).status, 302);
  assert.equal((await web(`${at}/200/gzip/broken`, { signal: AbortSignal.timeout(60) })).status, 200);
  await new Promise((ok) => setTimeout(ok, 150));
  await assert.rejects((await web(`${at}/200/gzip/broken`, { signal: soon() })).text());
});

test('it goes where an address has moved to, and a key stays with the address it was meant for', async (t) => {
  const keys: unknown[] = [], there = await server(t, (req, res) => { keys.push(req.headers.authorization); res.end('there'); });
  const here = await server(t, (req, res) => {
    keys.push(req.headers.authorization);
    if (req.url === '/end') return void res.end('here');
    res.writeHead(302, { location: { '/out': `${there}/x`, '/in': '/end', '/round': '/round', '/odd': 'file:///etc/passwd' }[req.url!]! }).end();
  });
  const ask = (p: string, o = {}) => web(`${here}${p}`, { headers: { authorization: 'Bearer k' }, signal: soon(), ...o });
  assert.equal(await (await ask('/in')).text(), 'here');
  assert.deepEqual(keys.splice(0), ['Bearer k', 'Bearer k']);
  assert.equal(await (await ask('/out')).text(), 'there');
  assert.deepEqual(keys.splice(0), ['Bearer k', undefined]);
  await assert.rejects(ask('/round'));
  await assert.rejects(ask('/odd'));
  await assert.rejects(ask('/in', { method: 'POST', body: 'x' }), 'what was sent is not sent on');
  const r = await ask('/out', { redirect: 'manual' });
  assert.deepEqual([r.status, r.headers.get('location')], [302, `${there}/x`]);
});

test('half an answer is an error and not a short answer; a silent one ends; one that nobody reads is let go', async (t) => {
  let shut = 0;
  const at = await server(t, (req, res) => {
    req.socket.once('close', () => { shut++; });
    if (req.url === '/silent') return;
    const all = zlib.gzipSync(long + Math.random());
    if (req.url === '/half') { res.writeHead(200, { 'content-length': 1000 }).write('half'); setTimeout(() => res.destroy(), 20); }
    if (req.url === '/halfpacked') { res.writeHead(200, { 'content-encoding': 'gzip' }).write(all.subarray(0, all.length >> 1)); setTimeout(() => res.destroy(), 20); }
    if (req.url === '/stops') res.writeHead(200).write('it begins');
    if (req.url === '/much') res.writeHead(200).write(Buffer.alloc(5_000_000));
  });
  for (const p of ['/half', '/halfpacked']) { const r = await web(at + p, { signal: soon() }); await assert.rejects(r.text(), p); }
  await assert.rejects(web(`${at}/silent`, { signal: AbortSignal.timeout(60) }), { name: 'TimeoutError' });
  const r = await web(`${at}/stops`, { signal: AbortSignal.timeout(100) });
  await assert.rejects(r.text());
  const was = shut;
  await web(`${at}/much`, { signal: AbortSignal.timeout(100) });
  await (await web(`${at}/much`, { signal: soon() })).body!.cancel();
  for (let i = 0; i < 100 && shut < was + 2; i++) await new Promise((ok) => setTimeout(ok, 10));
  assert.equal(shut, was + 2);
  await assert.rejects(web('http://127.0.0.1:1/', { signal: soon() }), { code: 'ECONNREFUSED' });
});

test('asking does not load the library behind fetch', async (t) => {
  const at = await server(t, (_, res) => res.end('ok')), file = new URL('../src/core/web.ts', import.meta.url).href;
  const child = `const { web } = await import(${JSON.stringify(file)}); const r = await web(${JSON.stringify(at)}, { signal: AbortSignal.timeout(3000) }); console.log(await r.text(), process.moduleLoadList.filter((x) => /undici/.test(x)).length)`;
  const { promise, resolve } = Promise.withResolvers<string>();
  execFile(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', child], (_, out) => resolve(out));
  assert.equal((await promise).trim(), 'ok 0');
});

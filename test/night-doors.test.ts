import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { shop } from './square-parts.ts';

/** A request with a Host header of its own, which fetch does not allow. */
const ask = (port: string, path: string, host: string, headers: Record<string, string> = {}) => new Promise<{ status: number; text: string }>((ok, no) => http.get({ host: '127.0.0.1', port, path, headers: { host, ...headers } }, (r) => { let t = ''; r.on('data', (d) => (t += d)); r.on('end', () => ok({ status: r.statusCode!, text: t })); }).on('error', no));
test('The new doors: a page of another name gets nothing, and without signing in there is no copy, no key and no text', async (t) => {
  const { post, base, cookie } = await shop(t, { demo: false }) as any, port = new URL(base).port;
  const line = /curl -fsS (\S+) \|/.exec((await post('connections/line', { name: 'Desk', allow: false })).unix)![1]!, path = new URL(line).pathname;
  const evil = await ask(port, path, 'evil.example');
  assert.ok(evil.status >= 400 && !/tsak_/.test(evil.text), `${evil.status} ${evil.text.slice(0, 80)}`);
  assert.match((await ask(port, path, `127.0.0.1:${port}`)).text, /tsak_/, 'the line itself still works after that');
  for (const p of ['/copy', '/memory.md', '/api/told?project=general', '/api/t3here']) assert.equal((await ask(port, p, `127.0.0.1:${port}`)).status, 401, p);
  assert.equal((await fetch(`${base}/api/copy/key`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: '{}' })).status, 401);
  // A press from another site is not a press.
  assert.ok((await fetch(`${base}/api/copy/key`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example', cookie }, body: '{}' })).status >= 400);
  assert.ok((await fetch(`${base}/api/connections/line`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example', cookie }, body: '{"name":"x"}' })).status >= 400);
});

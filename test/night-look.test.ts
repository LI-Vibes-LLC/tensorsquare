import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { findT3, served, tailnet, whatIs } from '../src/t3look.ts';

const STATUS = JSON.stringify({ TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } }, Web: { 'box.example.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:7777' } } }, 'box.example.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3773' } } } } });
const UP = '{"BackendState":"Running","Self":{"DNSName":"box.example.ts.net."}}';
/** Tailscale's two answers; null: the program is not there. */
const says = (who: string | null, serve: string) => async (_: string, args: string[]) => ({ there: who !== null, out: args[0] === 'status' ? who ?? '' : serve });
test('The private address that leads to T3 Code is read from what Tailscale lists', async () => {
  const n = await tailnet(says(UP, STATUS));
  assert.deepEqual([served(3773, n), served(7777, n), n.taken.sort()], [['https://box.example.ts.net:8443'], ['https://box.example.ts.net'], ['443', '8443']]);
  assert.deepEqual(served(3773, await tailnet(says(UP, 'not json'))), []);
});
test('An address is private only when Tailscale runs, this very port leads here, and Funnel does not open it to everybody. What nobody could check is not called private', async () => {
  const at = 'https://box.example.ts.net', is = async (who: string | null, serve: string, address = at, port = 7777) => whatIs(address, port, await tailnet(says(who, serve)));
  const web = (port: number, more: object = {}) => JSON.stringify({ TCP: { 443: {} }, Web: { 'box.example.ts.net:443': { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } }, ...more });
  assert.equal(await is(UP, web(7777)), 'private');
  assert.equal(await is(UP, web(7777, { AllowFunnel: { 'box.example.ts.net:443': true } })), 'public');
  assert.equal(await is(UP, web(7777, { AllowFunnel: { 'box.example.ts.net:443': false, 'box.example.ts.net:8443': true } })), 'private');
  assert.equal(await is(UP, web(3773)), 'taken');
  assert.equal(await is(UP, JSON.stringify({ Foreground: { x: { TCP: { 443: {} }, Web: { 'box.example.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3773' } } } } } } })), 'taken', 'also by one that runs in a window');
  assert.equal(await is(UP, '{"TCP":{"443":{"TCPForward":"127.0.0.1:5432"}}}'), 'taken');
  assert.equal(await is(UP, 'null'), 'off');
  assert.equal(await is('{"BackendState":"Stopped","Self":{"DNSName":"box.example.ts.net."}}', web(7777)), 'off');
  assert.equal(await is(UP, ''), 'unchecked', 'it did not say what it serves');
  assert.equal(await is(null, ''), 'unchecked');
  assert.equal(await is(UP, web(7777), 'https://other.example.ts.net'), 'unchecked', 'the name of another machine');
  assert.equal(await is(UP, web(7777), 'https://square.example.com'), 'unchecked');
});
test('Only a real T3 Code is found, not another program on that port', async (t) => {
  let t3 = true;
  const s = http.createServer((q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify(t3 && q.url === '/.well-known/oauth-protected-resource/mcp' ? { scopes_supported: ['orchestration:read', 'orchestration:operate'] } : {})); });
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
  t.after(() => s.close());
  const port = (s.address() as { port: number }).port, ask = says(UP, STATUS.replace('3773', String(port)));
  assert.deepEqual(await findT3({ port, ask }), { here: `http://127.0.0.1:${port}`, private: 'https://box.example.ts.net:8443' });
  assert.deepEqual(await findT3({ port, ask: says(null, '') }), { here: `http://127.0.0.1:${port}`, private: null });
  t3 = false;
  assert.deepEqual(await findT3({ port, ask }), { here: null, private: null });
});

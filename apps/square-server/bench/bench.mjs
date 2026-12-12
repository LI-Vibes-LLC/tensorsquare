// The concurrent-agent benchmark (AC-26, L0: "the bounded fixture benchmark"). On the server, after a build:
//   node apps/square-server/bench/bench.mjs [agents=10] [rounds=20]
// A scratch Square in a temporary directory (never the live one): N agents each ask the next one and read their
// inbox, R rounds, all at once; the worker runs alongside. Prints latency per operation (p50, p95, max), throughput,
// and the process's memory, as JSON, for docs/bench/.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp, closeSquare, loadConfig, openSquare, Worker } from '../dist/index.js';
import { createOwner } from '../dist/auth/owner.js';
import { base32Decode, currentStep, hotp, newTotpSecret } from '../dist/auth/totp.js';

const agents = Number(process.argv[2] ?? 10);
const rounds = Number(process.argv[3] ?? 20);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-bench-'));
const port = 20000 + Math.floor(Math.random() * 5000);
const sq = openSquare(loadConfig({ TS_HANDLE: 'bench', TS_DATA_DIR: dir, TS_PORT: String(port), TS_CUSTODY: 'dev' }));
const secret = newTotpSecret();
await createOwner(sq.db, sq.sealer, { username: 'bench', password: 'correct horse battery', totpSecret: secret });
const server = createApp(sq).listen(port, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${port}`;
const worker = new Worker(sq);
void worker.run(500);

const login = await fetch(`${base}/api/v1/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ password: 'correct horse battery', code: hotp(base32Decode(secret), currentStep()) }) });
const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
const { csrf } = await login.json();
const api = async (method, p, body) => (await fetch(`${base}${p}`, { method, headers: { 'content-type': 'application/json', origin: base, cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) })).json();

// Same vendor and pass-through, so nothing waits for an owner: this measures the Square, not mediation.
const made = [];
for (let i = 0; i < agents; i++) made.push(await api('POST', '/api/v1/agents', { name: `Bench ${i}`, vendor: 'bench', mediation: 'pass_through' }));
const clients = await Promise.all(
  made.map(async (m) => {
    const c = new Client({ name: 'bench', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${m.key}` } } }));
    return c;
  }),
);

const times = { ask: [], inbox: [] };
let errors = 0;
const codes = {};
const timed = async (kind, fn) => {
  const t = performance.now();
  try {
    const r = await fn();
    if (r?.structuredContent?.error) {
      errors++;
      codes[`${kind}:${r.structuredContent.error}`] = (codes[`${kind}:${r.structuredContent.error}`] ?? 0) + 1;
    }
  } catch (e) {
    errors++;
    const m = `${kind}:thrown:${String(e?.message ?? e).slice(0, 60)}`;
    codes[m] = (codes[m] ?? 0) + 1;
  }
  times[kind].push(performance.now() - t);
};
const started = performance.now();
await Promise.all(
  clients.map(async (c, i) => {
    for (let r = 0; r < rounds; r++) {
      await timed('ask', () => c.callTool({ name: 'square_ask', arguments: { to: [`Bench ${(i + 1) % agents}`], text: `round ${r} from ${i}` } }));
      await timed('inbox', () => c.callTool({ name: 'square_inbox', arguments: { claim: true } }));
    }
  }),
);
const elapsed = (performance.now() - started) / 1000;
const pct = (a, p) => {
  const s = [...a].sort((x, y) => x - y);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] * 10) / 10;
};
const mem = process.memoryUsage();
console.log(
  JSON.stringify(
    {
      at: new Date().toISOString(),
      agents,
      rounds,
      operations: times.ask.length + times.inbox.length,
      errors,
      error_codes: codes,
      seconds: Math.round(elapsed * 10) / 10,
      per_second: Math.round(((times.ask.length + times.inbox.length) / elapsed) * 10) / 10,
      ask_ms: { p50: pct(times.ask, 50), p95: pct(times.ask, 95), max: pct(times.ask, 100) },
      inbox_ms: { p50: pct(times.inbox, 50), p95: pct(times.inbox, 95), max: pct(times.inbox, 100) },
      rss_mb: Math.round(mem.rss / 1048576),
      heap_mb: Math.round(mem.heapUsed / 1048576),
      note: 'one process (server and worker together), scratch Square, custody dev, loopback',
    },
    null,
    2,
  ),
);
worker.stop();
await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
server.close();
closeSquare(sq);
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);

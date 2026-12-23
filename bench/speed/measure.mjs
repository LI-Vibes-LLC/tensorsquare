// What the app costs, as one table:  node bench/speed/measure.mjs [--app <folder>] [--things 1400] [--parts start,page,ops,idle,backup,night] [--times 100] [--data <folder>] [--out <file.json>]
// It fills a data folder with made-up things, starts the real server beside it the way the installer does, and uses it. Nothing here touches a real one.
// On Linux everything is read from /proc: processor time, memory, wake-ups and bytes written. Elsewhere those stay empty.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { projects, world } from './world.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i < 0 ? d : process.argv[i + 1]; };
const app = path.resolve(arg('app', path.join(import.meta.dirname, '..', '..'))), things = Number(arg('things', 1400)), parts = arg('parts', 'start,page,ops,idle,backup,night').split(','), linux = process.platform === 'linux', seconds = Number(arg('idle', 40)), times = Number(arg('times', 100));
const given = arg('data', ''), dir = given || fs.mkdtempSync(path.join(os.tmpdir(), 'ts-speed-')), data = path.join(dir, 'data'), out = [];
const nap = (ms) => new Promise((r) => setTimeout(r, ms)), sorted = (l) => [...l].sort((a, b) => a - b), mid = (l) => sorted(l)[Math.floor(l.length / 2)], p95 = (l) => sorted(l)[Math.min(l.length - 1, Math.floor(l.length * 0.95))];
const say = (area, name, unit, values, extra = {}) => { const l = [values].flat(); out.push({ area, name, unit, mid: mid(l), low: Math.min(...l), high: Math.max(...l), n: l.length, ...extra }); };
const round = (x) => (Math.abs(x) >= 100 ? Math.round(x) : Math.round(x * 100) / 100);

/* ---- the server ---- */
// The same words the installer puts into the service, so a flag that is not installed is not measured either.
const line = /^ExecStart=\S+\/node (.*)\$TS_HOME\/app\/(src\/main\.ts|\S+)$/m.exec(fs.readFileSync(path.join(app, 'install.sh'), 'utf8').replace(/\r/g, ''));
const unit = Object.fromEntries([...fs.readFileSync(path.join(app, 'install.sh'), 'utf8').replace(/\r/g, '').matchAll(/^Environment=(?!TS_HOME)([A-Z_]+)=(\S+)$/gm)].map((m) => [m[1], m[2].replaceAll('$TS_HOME/app', path.join(dir, 'app')).replaceAll('$TS_HOME', dir)]));
const flags = [...line[1].trim().split(' ').map((f) => f.replaceAll('$TS_HOME/app', app).replaceAll('$TS_HOME', dir)), path.join(app, line[2])];
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const agent = new http.Agent({ keepAlive: true, maxSockets: 8 });
function call(port, o, body) {
  return new Promise((ok, no) => {
    const t = performance.now(), req = http.request({ host: '127.0.0.1', port, agent, ...o }, (res) => {
      const got = [];
      res.on('data', (c) => got.push(c));
      res.on('end', () => ok({ ms: performance.now() - t, status: res.statusCode, body: Buffer.concat(got), headers: res.headers }));
    });
    req.on('error', no);
    req.end(body);
  });
}
const proc = (pid) => {
  if (!linux) return null;
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' '), status = fs.readFileSync(`/proc/${pid}/status`, 'utf8'), kb = (k) => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(status)?.[1] ?? 0) / 1024;
  const io = Object.fromEntries(fs.readFileSync(`/proc/${pid}/io`, 'utf8').trim().split('\n').map((l) => l.split(': ')).map(([k, v]) => [k, Number(v)]));
  const roll = /^Pss:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))?.[1], wake = {};
  let run = 0;
  for (const t of fs.readdirSync(`/proc/${pid}/task`)) try {
    const s = fs.readFileSync(`/proc/${pid}/task/${t}/status`, 'utf8'), name = /^Name:\s+(.*)$/m.exec(s)[1];
    wake[name] = (wake[name] ?? 0) + Number(/^voluntary_ctxt_switches:\s+(\d+)/m.exec(s)[1]);
    run += Number(fs.readFileSync(`/proc/${pid}/task/${t}/schedstat`, 'utf8').split(' ')[0]) / 1e6; // to the microsecond, where stat only counts hundredths
  } catch { /* that thread is gone */ }
  return { ticks: (Number(stat[11]) + Number(stat[12])) * 10, cpu: run, rss: kb('VmRSS'), anon: kb('RssAnon'), peak: kb('VmHWM'), pss: Number(roll) / 1024, wrote: io.write_bytes - io.cancelled_write_bytes, wake, wakes: Object.values(wake).reduce((a, b) => a + b, 0) };
};
async function start(where = data, more = {}) {
  const port = await freePort(), t = performance.now();
  const c = spawn(process.execPath, flags, { cwd: app, env: { ...process.env, ...unit, TS_HOME: path.join(dir, 'home'), TS_DATA: where, TS_PORT: String(port), TS_BOT_PORT: '0', ...more }, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  c.stderr.on('data', (d) => { err += d; });
  for (;;) {
    if (c.exitCode !== null) throw new Error(`The server stopped: ${err.slice(0, 2000)}`);
    try { if ((await call(port, { path: '/healthz', agent: undefined })).status === 200) break; } catch { /* not yet */ }
    await nap(2);
  }
  const ms = performance.now() - t, first = proc(c.pid);
  return { port, pid: c.pid, ms, first, stop: () => new Promise((r) => { c.once('exit', r); c.kill(); }), errors: () => err };
}

/* ---- made-up things ---- */
let made;
if (fs.existsSync(path.join(data, 'made.json'))) made = JSON.parse(fs.readFileSync(path.join(data, 'made.json'), 'utf8'));
else {
  fs.mkdirSync(data, { recursive: true });
  const f = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(import.meta.dirname, 'fill.mjs'), app, data, String(things)], { stdio: 'inherit' });
  if (f.status) process.exit(1);
  made = JSON.parse(fs.readFileSync(path.join(data, 'made.json'), 'utf8'));
}
const cookieFor = (d) => `ts_${createHash('sha256').update(path.resolve(d, 'square.db')).digest('hex').slice(0, 10)}`;
const own = { cookie: `${cookieFor(data)}=${made.session}` }, bot = { authorization: `Bearer ${made.agent}`, 'content-type': 'application/json', accept: 'application/json', 'x-tensorbank-project': projects[1] };
say('size', 'database for each thing', 'bytes', made.bytes / made.things);
say('size', 'database', 'MB', made.bytes / 1e6);
say('size', 'text itself for each thing', 'bytes', made.chars / made.things);
say('size', 'filling it, for each thing', 'ms', (made.seconds * 1000) / made.things);

/* ---- doing nothing ---- */
// Three servers, each on a copy of its own, beside everything else: what is waited for costs nobody anything, and each process is counted alone.
async function idle() {
  const { FakeT3 } = await import(pathToFileURL(path.join(app, 'src', 'demo', 'fake-t3.ts')).href), { fillT3 } = await import(pathToFileURL(path.join(app, 'src', 'demo.ts')).href);
  const quietly = async (name, o, i) => {
    const t3 = await new FakeT3().start();
    fillT3(t3);
    const data = path.join(dir, `idle${i}`), secrets = path.join(data, 'keys', 'secrets.json');
    fs.mkdirSync(data, { recursive: true });
    fs.copyFileSync(path.join(dir, 'data', 'square.db'), path.join(data, 'square.db'));
    fs.mkdirSync(path.dirname(secrets), { recursive: true });
    fs.rmSync(secrets, { force: true });
    if (o.t3) {
      fs.writeFileSync(secrets, JSON.stringify({ t3: [{ id: t3.environmentId, base: t3.base, token: t3.token, expiresAt: Date.now() + 30 * 86_400_000 }] }), { mode: 0o600 });
      const { DatabaseSync } = await import('node:sqlite'), db = new DatabaseSync(path.join(data, 'square.db'));
      db.prepare(`INSERT OR IGNORE INTO machines(id, label, via, base, status, last_ok) VALUES(?, 'Example laptop', NULL, ?, 'ok', ?)`).run(t3.environmentId, t3.base, Date.now());
      db.close();
    }
    const s = await start(data);
    const own = { cookie: `${cookieFor(data)}=${made.session}` };
    let events = null;
    if (o.screen) {
      await page(s.port, new Map(), own);
      events = http.get({ host: '127.0.0.1', port: s.port, path: '/api/events', headers: own }, (r) => r.resume());
      events.on('error', () => undefined);
    }
    await nap(9000); // past what it does right after a start
    const a = proc(s.pid), n0 = t3.calls.length;
    await nap(seconds * 1000);
    const b = proc(s.pid), hour = 3600 / seconds, who = Object.entries(b.wake).map(([k, v]) => [k, v - (a.wake[k] ?? 0)]).filter(([, v]) => v > 0).sort((x, y) => y[1] - x[1]).slice(0, 4).map(([k, v]) => `${k} ${v}`).join(', ');
    say('doing nothing', `${name}: processor time in an hour`, 's', ((b.cpu - a.cpu) * hour) / 1000);
    say('doing nothing', `${name}: wake-ups in a second`, '', (b.wakes - a.wakes) / seconds, { who });
    say('doing nothing', `${name}: written to disk in an hour`, 'MB', ((b.wrote - a.wrote) * hour) / 1e6);
    if (o.t3) say('doing nothing', `${name}: questions to T3 Code in an hour`, '', (t3.calls.length - n0) * hour);
    say('memory', `${name}, doing nothing`, 'MB', b.rss, { pss: b.pss });
    events?.destroy();
    await s.stop();
    t3.stop();
  };
  await Promise.all([quietly('nobody there, no T3 Code', {}, 0), quietly('nobody there, T3 Code connected', { t3: true }, 1), quietly('a screen open, T3 Code connected', { t3: true, screen: true }, 2)]);
}

/* ---- starting ---- */
// The first one after a change may write its caches. An installed app starts that way once, and never again.
{ const s = await start(); await nap(300); await s.stop(); }
if (parts.includes('start')) {
  const ms = [], cpu = [], rss = [];
  for (let i = 0; i < 7; i++) { const s = await start(); ms.push(s.ms); if (linux) { cpu.push(s.first.cpu); rss.push(s.first.rss); } await s.stop(); }
  say('start', 'until the first answer', 'ms', ms);
  if (linux) say('start', 'processor time until then', 'ms', cpu), say('start', 'memory at the first answer', 'MB', rss);
}

/* ---- one page, as a browser asks for it ---- */
const TOPICS = ['make', 'share', 'hear', 'learn', 'five', 'night', 'blocks', 'loop', 'github', 'site', 'tests', 'packs', 'bank', 'settings'];
const QUERY = { bank: '?part=facts&limit=200', share: '?older=30', night: '?older=20', hear: '?older=30', learn: '?older=60', loop: '?older=30' };
async function page(port, seen = new Map(), who = own) {
  let requests = 0, wire = 0;
  const h = { ...who, 'accept-encoding': 'gzip, br, zstd', 'sec-fetch-site': 'same-origin' };
  const get = async (p) => {
    const had = seen.get(p);
    if (had && /max-age=(?!0)/.test(had.cache)) return had.body;
    const r = await call(port, { path: p, headers: { ...h, ...(had?.tag ? { 'if-none-match': had.tag } : {}) } });
    requests++;
    wire += r.body.length + JSON.stringify(r.headers).length;
    if (r.status === 304) return had.body;
    const enc = r.headers['content-encoding'], z = await import('node:zlib'), body = (enc === 'br' ? z.brotliDecompressSync(r.body) : enc === 'gzip' ? z.gunzipSync(r.body) : enc === 'zstd' ? z.zstdDecompressSync(r.body) : r.body).toString('utf8');
    if (!p.startsWith('/api/') && r.headers['cache-control'] !== 'no-store') seen.set(p, { tag: r.headers.etag, cache: r.headers['cache-control'] ?? '', body });
    return body;
  };
  const html = await get('/'), done = new Set(['/']);
  const js = async (p) => { if (done.has(p)) return; done.add(p); const s = await get(p); await Promise.all([...s.matchAll(/(?:^|[;}\n])\s*(?:import|export)[^'"()]*?['"](\.\/[\w./-]+\.js(?:\?[\w=.-]+)?)['"]/g)].map((m) => js(path.posix.join(path.posix.dirname(p), m[1])))); };
  await Promise.all([...html.matchAll(/<(?:link|script)[^>]*(?:href|src)="(\/[^"]+)"/g)].map((m) => (/\.js/.test(m[1]) ? js(m[1]) : done.has(m[1]) ? 0 : (done.add(m[1]), get(m[1])))));
  // A page that brings what it shows asks for nothing more.
  if (!html.includes('id="first"')) { await get('/api/me'); await Promise.all(TOPICS.map((t) => get(`/api/${t}${QUERY[t] ?? ''}`))); }
  return { requests, wire };
}
const mcp = (port, name, args, more = {}) => call(port, { method: 'POST', path: '/mcp', headers: { ...bot, ...more } }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }));
const press = (port, p, b) => call(port, { method: 'POST', path: `/api/${p}`, headers: { ...own, 'content-type': 'application/json', origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' } }, JSON.stringify(b));

const idling = parts.includes('idle') && linux ? idle() : null;

if (parts.some((p) => ['page', 'ops', 'backup'].includes(p))) {
  const s = await start(), w = world(99);
  if (linux) { await nap(6500); say('memory', 'a few seconds after the start', 'MB', proc(s.pid).rss); }
  if (parts.includes('page')) {
    const cold = [], warm = [], ms = [], cpu = [];
    for (let i = 0; i < 9; i++) {
      const seen = new Map(), a = await page(s.port, seen), c0 = proc(s.pid), t = performance.now(), b = await page(s.port, seen);
      cold.push(a);
      warm.push(b);
      ms.push(performance.now() - t);
      if (linux) cpu.push(proc(s.pid).cpu - c0.cpu);
    }
    say('page', 'requests, nothing kept yet', '', cold[0].requests);
    say('page', 'on the wire, nothing kept yet', 'KB', cold[0].wire / 1000);
    say('page', 'requests, second visit', '', warm[0].requests);
    say('page', 'on the wire, second visit', 'KB', warm[0].wire / 1000);
    say('page', 'the server\'s part of a second visit', 'ms', ms);
    if (linux) say('page', 'processor time of a second visit', 'ms', cpu);
  }
  if (parts.includes('ops')) {
    const qs = w.questions(100), run = async (name, fn, n = times) => {
      await fn(0); // the first one of its kind prepares its statements
      const c0 = proc(s.pid), ms = [];
      for (let i = 0; i < n; i++) {
        const r = await fn(i);
        if (r.status !== 200 || (r.body.includes('"isError":true'))) throw new Error(`${name}: ${r.status} ${r.body.toString().slice(0, 300)}`);
        ms.push(r.ms);
      }
      const c1 = proc(s.pid);
      say('memory use', name, 'ms', ms, { p95: p95(ms), ...(linux ? { cpu: (c1.cpu - c0.cpu) / n, wrote: (c1.wrote - c0.wrote) / n } : {}) });
    };
    await run('search in the app', (i) => call(s.port, { path: `/api/search?q=${encodeURIComponent(qs[i])}`, headers: own }));
    await run('Ctrl K, from the key to the server\'s answer', (i) => call(s.port, { path: `/api/find?q=${encodeURIComponent(qs[i].slice(0, 200))}`, headers: own }));
    await run('an agent\'s search', (i) => mcp(s.port, 'memory_search', { query: qs[i] }));
    // From a task in T3 Code. Then it is written down what that task was given.
    await run('the same, asked from a task', (i) => mcp(s.port, 'memory_search', { query: qs[i] }, { 'x-t3-thread-id': `task-${i >> 3}`, 'x-tensorbank-machine': 'laptop' }));
    await run('the brief an agent begins with', () => mcp(s.port, 'memory_brief', {}));
    await run('a question answered', (i) => press(s.port, 'bank/ask', { q: qs[i] }));
    await run('a note saved', () => mcp(s.port, 'memory_save', { text: w.text(w.int(200, 1600)) }));
    await run('the TensorBank page', () => call(s.port, { path: `/api/bank${QUERY.bank}`, headers: own }), Math.min(30, times));
    if (linux) { const a = proc(s.pid); await nap(8000); const b = proc(s.pid); say('memory', 'after an hour\'s worth of work', 'MB', b.rss, { pss: b.pss, anon: b.anon }); say('memory', 'highest', 'MB', a.peak); }
  }
  if (parts.includes('backup') && linux) {
    fs.mkdirSync(path.join(data, 'keys'), { recursive: true });
    if (!fs.existsSync(path.join(data, 'keys', 'backup.key'))) (await import(pathToFileURL(path.join(app, 'src', 'backup.ts')).href)).ensureKey(path.join(data, 'keys', 'backup.key'));
    const ms = [], cpu = [], wrote = [];
    let size = 0;
    for (let i = 0; i < 3; i++) {
      const a = proc(s.pid), t = performance.now(), r = await new Promise((ok, no) => { const q = http.request({ socketPath: path.join(data, 'run', 'control.sock'), path: '/backup', method: 'POST' }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => ok({ status: res.statusCode, b })); }); q.on('error', no); q.end(); });
      if (r.status !== 200) throw new Error(`backup: ${r.b}`);
      const b = proc(s.pid);
      ms.push(performance.now() - t);
      cpu.push(b.cpu - a.cpu);
      wrote.push((b.wrote - a.wrote) / 1e6);
      size = JSON.parse(r.b).bytes;
    }
    say('backup', 'a backup', 'ms', ms, { cpu: mid(cpu) });
    say('backup', 'written to disk for it', 'MB', wrote);
    say('backup', 'its size', 'MB', size / 1e6);
    say('memory', 'highest, with backups', 'MB', proc(s.pid).peak);
  }
  if (s.errors()) console.error(s.errors().slice(0, 1000));
  await s.stop();
}

/* ---- the work of a night ---- */
if (parts.includes('night')) {
  const f = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(import.meta.dirname, 'night.mjs'), app, data], { encoding: 'utf8' });
  if (f.status) console.error(f.stderr);
  else { const r = JSON.parse(f.stdout.trim().split('\n').at(-1)); say('night', 'one look of the clock', 'ms', r.ms); say('night', 'processor time of it', 'ms', r.cpu); }
}

await idling;
const file = arg('out', '');
if (file) fs.writeFileSync(file, JSON.stringify({ app, things: made.things, node: process.version, flags: line[1].trim(), out, parts: made.parts }));
console.log(`\n${made.things.toLocaleString('en-US')} things, ${path.basename(app)}, node ${process.version}, started with: ${line[1].trim()} ${line[2]}`);
const cell = (x, n) => String(x).padStart(n);
for (const o of out) console.log(`${`${o.area}: ${o.name}`.padEnd(78)}${cell(round(o.mid), 9)} ${o.unit.padEnd(6)}${o.n > 1 ? ` ${cell(round(o.low), 8)} to ${cell(round(o.high), 8)}` : ''}${o.cpu !== undefined ? `  processor ${round(o.cpu)} ms` : ''}${o.wrote ? `  written ${round(o.wrote / 1000)} KB` : ''}${o.pss ? `  own share ${round(o.pss)}` : ''}${o.who ? `  (${o.who})` : ''}`);
agent.destroy();
if (!given) fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);

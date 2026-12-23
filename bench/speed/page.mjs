// What the screens cost in a real browser:  node bench/speed/page.mjs --chrome <program> [--app <folder>[,<folder>...]] [--rounds 5] [--out <file.json>]
// It starts the demo of each version by itself and opens it in a headless Chrome. Several versions take turns, so that a busy moment hits all of them.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i < 0 ? d : process.argv[i + 1]; };
const apps = arg('app', path.join(import.meta.dirname, '..', '..')).split(',').map((a) => path.resolve(a)), rounds = Number(arg('rounds', 5)), chrome = arg('chrome', ''), idle = Number(arg('idle', 6));
const nap = (ms) => new Promise((r) => setTimeout(r, ms)), mid = (l) => [...l].sort((a, b) => a - b)[Math.floor(l.length / 2)], r1 = (x) => (x >= 100 ? Math.round(x) : Math.round(x * 10) / 10);
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-page-')), t0 = Date.now(), step = (s) => process.env.STEPS && console.error(`${((Date.now() - t0) / 1000).toFixed(1)} ${s}`);
process.on('unhandledRejection', (e) => { console.error(e); process.exit(1); });

/* ---- a browser, spoken to directly ---- */
async function browser() {
  const port = await freePort(), prof = fs.mkdtempSync(path.join(dir, 'prof-'));
  const c = spawn(chrome, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${prof}`, '--no-first-run', '--window-size=1440,900', 'about:blank'], { stdio: 'ignore' });
  let tabs;
  for (let i = 0; i < 100 && !tabs; i++) { try { tabs = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).filter((t) => t.type === 'page'); if (!tabs.length) tabs = null; } catch { /* starting */ } if (!tabs) await nap(100); }
  const ws = new WebSocket(tabs[0].webSocketDebuggerUrl), wait = new Map(), on = new Set();
  await new Promise((r) => { ws.onopen = r; });
  let n = 0;
  ws.onmessage = (m) => { const j = JSON.parse(m.data); if (j.id) { wait.get(j.id)?.(j); wait.delete(j.id); } else for (const f of on) f(j.method, j.params); };
  const send = (method, params = {}) => new Promise((ok, no) => { const id = ++n, late = setTimeout(() => no(new Error(`${method} took too long: ${JSON.stringify(params).slice(0, 200)}`)), 30_000); wait.set(id, (j) => { clearTimeout(late); j.error ? no(new Error(`${method}: ${j.error.message}`)) : ok(j.result); }); ws.send(JSON.stringify({ id, method, params })); });
  const run = async (js) => { const r = await send('Runtime.evaluate', { expression: `(async()=>{${js}})()`, awaitPromise: true, returnByValue: true, userGesture: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text); return r.result.value; };
  await send('Page.enable'); await send('Network.enable'); await send('Runtime.enable'); await send('Performance.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  // When is it there? The moment the side says what is on it, seen from inside the page: the headline has words, and the list beside the Square is not waiting any more.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(()=>{const seen=()=>{const p=document.querySelector('#panel'),l=document.querySelector('#line');if(!window.__there&&p&&l&&l.textContent.trim()&&p.textContent.trim()&&p.textContent.trim()!=='Loading'){requestAnimationFrame(()=>{window.__there??=performance.now()})}};new MutationObserver(seen).observe(document,{subtree:true,childList:true,characterData:true});window.__long=[];new PerformanceObserver(l=>{for(const e of l.getEntries())__long.push([Math.round(e.startTime),Math.round(e.duration)])}).observe({type:'longtask',buffered:true})})()` });
  // The page is one process, what paints it another: all of them together, from /proc.
  const cpu = () => { if (process.platform !== 'linux') return NaN; const kids = (pid) => { try { return fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(' ').filter(Boolean).flatMap((k) => [k, ...kids(k)]); } catch { return []; } }; let n = 0; for (const p of [c.pid, ...kids(c.pid)]) try { const s = fs.readFileSync(`/proc/${p}/stat`, 'utf8').split(') ')[1].split(' '); n += (Number(s[11]) + Number(s[12])) * 10; } catch { /* gone */ } return n; };
  return { send, run, on, cpu, stop: async () => { await send('Browser.close').catch(() => 0); ws.close(); await nap(200); c.kill(); } };
}
async function visit(b, url, { fresh = false } = {}) {
  let requests = 0, wire = 0, font = 0;
  const kinds = {}, of = new Map();
  const hear = (m, p) => {
    if (m === 'Network.requestWillBeSent') of.set(p.requestId, p.request.url);
    if (m === 'Network.loadingFinished' || m === 'Network.dataReceived') { const u = of.get(p.requestId) ?? '', got = m === 'Network.loadingFinished' ? p.encodedDataLength : 0; if (!/^(data|blob):/.test(u) && got > 0) { requests++; wire += got; const k = /\/api\//.test(u) ? 'data' : /\.(ttf|woff2)/.test(u) ? 'font' : /\.js/.test(u) ? 'scripts' : 'page'; kinds[k] = (kinds[k] ?? 0) + got; } }
  };
  if (fresh) { await b.send('Network.clearBrowserCache'); }
  b.on.add(hear);
  await b.send('Page.navigate', { url });
  let there = null;
  const until = Date.now() + 30_000;
  while (!there && Date.now() < until) { await nap(20); there = await b.run('return window.__there??null').catch(() => null); }
  if (!there) throw new Error(`${url} never got ready: ${await b.run('return document.body.innerText.slice(0,300)').catch((e) => e.message)}`);
  await nap(600);
  b.on.delete(hear);
  const p = await b.run(`const f=performance.getEntriesByName('first-contentful-paint')[0];return {fcp:f?.startTime??null,long:__long.filter(x=>x[0]<__there+300).reduce((n,x)=>n+x[1],0)}`);
  return { there, fcp: p.fcp, long: p.long, requests, wire: wire / 1000, kinds };
}
const cost = async (b, ms) => { const get = async () => Object.fromEntries((await b.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value])), a = await get(); await nap(ms); const z = await get(); return { task: ((z.TaskDuration - a.TaskDuration) / ms) * 1e6, style: ((z.RecalcStyleDuration - a.RecalcStyleDuration + z.LayoutDuration - a.LayoutDuration) / ms) * 1e6, script: ((z.ScriptDuration - a.ScriptDuration) / ms) * 1e6, heap: z.JSHeapUsedSize / 1e6, nodes: z.Nodes }; };

/* ---- one version ---- */
async function demo(app) {
  const port = await freePort(), c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(app, 'src', 'demo.ts')], { cwd: app, env: { ...process.env, TS_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let said = '';
  c.stdout.on('data', (d) => { said += d; });
  c.stderr.on('data', (d) => { said += d; });
  for (let i = 0; i < 200 && !/#pair=\S+/.test(said); i++) await nap(50);
  const url = /http:\/\/\S+#pair=\S+/.exec(said)?.[0];
  if (!url) throw new Error(`The demo in ${app} did not start: ${said.slice(0, 500)}`);
  return { url, base: url.split('/#')[0], stop: () => new Promise((r) => { c.once('exit', r); c.kill('SIGINT'); }) };
}
const all = new Map();
const put = (app, k, v) => { const m = all.get(app) ?? all.set(app, new Map()).get(app); (m.get(k) ?? m.set(k, []).get(k)).push(v); };
const servers = await Promise.all(apps.map(demo)), browsers = await Promise.all(apps.map(browser));
step('started');
for (let i = 0; i < apps.length; i++) { await visit(browsers[i], servers[i].url); step(`first ${apps[i]}`); await nap(1500); }
for (let r = 0; r < rounds; r++) for (let i = 0; i < apps.length; i++) {
  const b = browsers[i], s = servers[i], say = (k, v) => put(apps[i], k, v);
  await b.send('Page.navigate', { url: 'about:blank' });
  const cold = await visit(b, `${s.base}/#make`, { fresh: true });
  say('first visit: ms until it can be used', cold.there); say('first visit: ms until something is drawn', cold.fcp); say('first visit: requests', cold.requests); say('first visit: KB', cold.wire); for (const k of ['page', 'scripts', 'font', 'data']) say(`first visit: KB of ${k}`, (cold.kinds[k] ?? 0) / 1000); say('first visit: ms of long work', cold.long);
  await b.send('Page.navigate', { url: 'about:blank' });
  const warm = await visit(b, `${s.base}/#make`);
  say('second visit: ms until it can be used', warm.there); say('second visit: requests', warm.requests); say('second visit: KB', warm.wire);
  step(`visits ${i}`);
  // From one side to another: from the press to the next picture. Four sides, and three pages.
  say('another side: ms to the next picture', await b.run(`const nap=ms=>new Promise(r=>setTimeout(r,ms)),out=[];for(const i of [1,2,3,0]){const b=document.querySelector('#sides .s'+i);const t=performance.now();b.click();await new Promise(r=>requestAnimationFrame(()=>{const c=new MessageChannel();c.port1.onmessage=r;c.port2.postMessage(0)}));out.push(performance.now()-t);await nap(150)}return out.sort((a,b)=>a-b)[2]`));
  say('another side: ms of script', await b.run(`const nap=ms=>new Promise(r=>setTimeout(r,ms)),out=[];for(const i of [1,2,3,0]){const b=document.querySelector('#sides .s'+i);const t=performance.now();b.click();void document.body.offsetHeight;out.push(performance.now()-t);await nap(150)}return out.reduce((a,b)=>a+b)/4`));
  say('TensorBank tab: ms of script', await b.run(`const nap=ms=>new Promise(r=>setTimeout(r,ms));const t=performance.now();document.querySelector('#t-bank').click();void document.body.offsetHeight;const x=performance.now()-t;await nap(300);document.querySelector('#t-square').click();await nap(200);return x`));
  // Ctrl K: from the last key to the first thing that was found.
  say('Ctrl K: ms from the key to what was found', await b.run(`const nap=ms=>new Promise(r=>setTimeout(r,ms)),out=[];for(const w of ['price','launch','video']){dispatchEvent(new KeyboardEvent('keydown',{key:'k',ctrlKey:true,bubbles:true}));await nap(100);const q=document.querySelector('dialog.pal input');q.value=w;const t=performance.now();q.dispatchEvent(new Event('input',{bubbles:true}));for(let i=0;i<300;i++){await new Promise(r=>requestAnimationFrame(r));if([...document.querySelectorAll('dialog.pal .res .g')].some(g=>g.textContent!=='Go to'))break}out.push(performance.now()-t);document.querySelector('dialog.pal').close();await nap(100)}return out.sort((a,b)=>a-b)[1]`));
  step(`presses ${i}`);
  const p0 = b.cpu(), t0 = performance.now(), c = await cost(b, idle * 1000 / 2), whole = ((b.cpu() - p0) / (performance.now() - t0)) * 1000;
  say('standing there: share of a core, in thousandths', c.task); say('standing there: of that, script', c.script); say('standing there: of that, style and layout', c.style); say('standing there: thousandths of a core, all of the browser', whole); say('standing there: MB of the page\'s script memory', c.heap); say('standing there: elements', c.nodes);
}
/* ---- a phone on a slow line: 1.6 Mbit a second, 150 ms there and back, a processor a quarter as quick ---- */
for (let r = 0; r < Math.max(2, Math.ceil(rounds / 2)); r++) await Promise.all(apps.map(async (app, i) => {
  const b = browsers[i], s = servers[i];
  await b.send('Page.navigate', { url: 'about:blank' });
  await b.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: 200_000, uploadThroughput: 94_000 });
  await b.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const cold = await visit(b, `${s.base}/#make`, { fresh: true });
  put(app, 'slow phone, first visit: s until it can be used', cold.there / 1000); put(app, 'slow phone, first visit: s until something is drawn', cold.fcp / 1000);
  await b.send('Page.navigate', { url: 'about:blank' });
  const warm = await visit(b, `${s.base}/#make`);
  put(app, 'slow phone, second visit: s until it can be used', warm.there / 1000);
  await b.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await b.send('Emulation.setCPUThrottlingRate', { rate: 1 });
}));
await Promise.all(browsers.map((b) => b.stop()));
await Promise.all(servers.map((s) => s.stop()));
if (arg('out', '')) fs.writeFileSync(arg('out', ''), JSON.stringify(Object.fromEntries([...all].map(([k, m]) => [path.basename(k), Object.fromEntries(m)]))));
console.log(`${'In a browser'.padEnd(58)}${apps.map((a) => path.basename(a).padStart(22)).join('')}`);
for (const k of all.get(apps[0]).keys()) console.log(`${k.padEnd(58)}${apps.map((a) => { const l = all.get(a).get(k); return `${r1(mid(l))} (${r1(Math.min(...l))}-${r1(Math.max(...l))})`.padStart(22); }).join('')}`);
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);

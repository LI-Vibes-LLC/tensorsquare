// Fills a data folder with made-up things, through the app's own code:  node fill.mjs <app folder> <data folder> <things>
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { projects, world } from './world.mjs';

const [appDir, dataDir, count] = process.argv.slice(2), n = Number(count), load = (f) => import(pathToFileURL(path.resolve(appDir, f)).href);
const { build } = await load('src/main.ts'), { ScreenBus } = await load('src/app.ts'), { sha, secret } = await load('src/core/util.ts');
const t0 = performance.now(), bus = new ScreenBus();
bus.emit = () => undefined;
const p = build(dataDir, bus), w = world(7);
p.db.raw.exec('PRAGMA synchronous=OFF; PRAGMA cache_size=-300000'); // a made-up memory needs no safety, and is filled sooner
for (const k of projects) p.bank.ensureProject({ key: k, name: k.split('/').at(-1) });
for (let i = 0; i < n;) p.db.tx(() => { for (const to = Math.min(n, i + 250); i < to; i++) p.bank.addEvidence(w.thing(i)); });
const facts = Math.max(28, Math.round(n / 50));
p.db.tx(() => {
  for (let i = 0; i < facts; i++) {
    const f = w.fact(i);
    if (i % 3 === 2) p.bank.suggest({ ...f, level: 'agent' });
    else p.bank.settle(f);
  }
});
const token = secret(32), now = Date.now(), agent = p.connections.create({ name: 'Measuring', kind: 'agent', projects: 'all' });
p.db.run('INSERT INTO sessions(hash, name, created_at, last_at, expires_at) VALUES(?, ?, ?, ?, ?)', sha(token), 'Measuring', now, now, now + 86_400_000);
const file = path.join(dataDir, 'square.db'), kept = p.db.get('SELECT COUNT(*) n FROM bank_evidence').n;
let chars = 0;
for (const r of p.db.raw.prepare('SELECT id FROM bank_evidence').all()) chars += p.bank.get(r.id, { projects }).evidence.text.length;
p.db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
let parts = [];
try {
  parts = p.db.all('SELECT name, SUM(pgsize) bytes, SUM(unused) unused FROM dbstat GROUP BY name ORDER BY bytes DESC LIMIT 14').map((x) => ({ ...x }));
} catch { /* no dbstat in this Node */ }
p.db.close();
fs.writeFileSync(path.join(dataDir, 'made.json'), JSON.stringify({ things: kept, chars, facts, bytes: fs.statSync(file).size, seconds: (performance.now() - t0) / 1000, parts, session: token, cookie: `ts_${sha(path.resolve(file)).slice(0, 10)}`, agent: agent.token }));

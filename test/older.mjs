// Runs the code of an older version on some data, in a process of its own: node test/older.mjs <its folder> make|use <data folder>
// make: fills the folder with that version's own made-up company and a few awkward texts. use: opens it as that version does, searches, asks for every screen, forgets, writes, and says what came back.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [, , root, cmd, dir] = process.argv, from = (f) => import(pathToFileURL(path.join(root, f)).href);
const quiet = { emit() {} };
const N = 'example.com/northlight/northlight';
if (cmd === 'make') {
  const { demo } = await from('src/demo.ts'), d = await demo(0), { bank, db } = d.parts;
  const add = (text, o = {}) => bank.addEvidence({ project: N, source: 'thread', author: 'Claude Code', role: 'agent', text, ...o });
  const long = Array.from({ length: 60 }, (_, i) => `Paragraph ${i} about the zeppelin timetable. It leaves at ${i} past nine, and the crew of ${i * 3} waits.${i % 7 ? ' ' : '\n\n'}`).join('');
  for (let i = 0; i < 40; i++) add(`Note ${i}: the harbour crane number ${i * 17} lifts ${i} tons on Tuesday.`, { ref: `m/t${i}`, at: 1_790_000_000_000 + i * 1000, project: i % 2 ? N : 'example.com/northlight/billing' });
  add(long, { ref: 'm/long', role: 'owner', author: 'Example', at: 1_790_000_100_000 });
  add('Yes, the violet one, and keep $1,250 for it.', { ref: 'm/asked', role: 'owner', author: 'Example', at: 1_790_000_200_000, asked: { by: 'Codex', text: 'Which kettle should the bakery in Übersee buy, the violet or the green one?' } });
  add('Ünïcode, 日本語のメモ, emoji 🏗️ and a path /srv/example/kettle.toml, also \ufb01ne print.', { ref: 'm/odd', at: 1_790_000_300_000 });
  const gone = add('The passphrase of the walrus club is marmalade under the piano.', { ref: 'm/gone' });
  bank.forget({ evidenceId: gone.id });
  bank.settle({ project: N, kind: 'rule', subject: 'Harbour crane', statement: 'Never lift more than 40 tons with the harbour crane.', value: '40 tons' });
  fs.mkdirSync(dir, { recursive: true });
  db.raw.exec(`VACUUM INTO '${path.join(dir, 'square.db').replace(/'/g, "''")}'`);
  fs.cpSync(path.join(path.dirname(db.file), 'files'), path.join(dir, 'files'), { recursive: true });
  await d.stop();
  process.exit(0);
}
const { serve, build } = await from('src/main.ts'), { createPairingCode } = await from('src/pairing.ts');
const p = build(dir, quiet), all = p.bank.projects().map((x) => x.key), out = { finds: {}, screens: {} };
const find = (q) => p.bank.search(q, { projects: all, limit: 8 }).map((h) => `${h.type} ${h.id} ${h.match} ${h.text.slice(0, 60)}`);
for (const q of ['harbour crane tons', 'harbuor', 'zeppelin timetable crew', '"nine, and the crew"', 'violet kettle Übersee', '$1,250', '日本語のメモ', '/srv/example/kettle.toml', 'price of Pro', 'walrus marmalade', 'overdue reminder']) out.finds[q] = find(q);
out.answer = p.bank.ask('How much may the harbour crane lift?', { projects: all }).sentence;
out.facts = p.bank.facts({ includeOld: true }).length;
out.dates = p.db.all("SELECT count(*) AS n FROM bank_evidence")[0].n;
// Written and forgotten by that version, and gone from the file.
const e = p.bank.addEvidence({ project: N, source: 'note', author: 'You', role: 'owner', text: 'A quokka juggles the turnips at midnight.' });
out.wrote = find('quokka turnips').length;
p.bank.forget({ evidenceId: e.id });
const long = p.db.get("SELECT id FROM bank_evidence WHERE ref = 'm/long'");
if (long) p.bank.forget({ evidenceId: long.id });
out.left = [...find('quokka'), ...find('zeppelin')].length;
p.db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
const words = fs.readFileSync(path.join(dir, 'square.db')).toString('latin1');
out.inFile = ['quokka', 'zeppelin', 'marmalade'].filter((w) => words.toLowerCase().includes(w));
out.sound = Object.values(p.db.raw.prepare('PRAGMA integrity_check').get())[0];
p.db.close();
// Every screen, as a browser asks for it.
const s = await serve({ dataDir: dir, port: 0, botPort: 0, demo: true }), url = `http://127.0.0.1:${s.port}`, { code } = createPairingCode(s.parts.db);
const r = await fetch(`${url}/api/pair`, { method: 'POST', headers: { origin: url, 'content-type': 'application/json' }, body: JSON.stringify({ code }) }), cookie = r.headers.get('set-cookie').split(';')[0];
for (const w of ['make', 'share', 'hear', 'learn', 'bank', 'five', 'night', 'blocks', 'loop', 'github', 'settings', 'updates']) out.screens[w] = (await fetch(`${url}/api/${w}`, { headers: { cookie } })).status;
await s.stop();
console.log(JSON.stringify(out));
process.exit(0);

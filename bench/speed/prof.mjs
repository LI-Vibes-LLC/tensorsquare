// The functions a .cpuprofile spent its time in, the largest first:  node prof.mjs <file.cpuprofile> [how many]
import fs from 'node:fs';

const p = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')), many = Number(process.argv[3] ?? 25), by = new Map(p.nodes.map((n) => [n.id, n])), self = new Map(), up = new Map();
for (const n of p.nodes) for (const c of n.children ?? []) up.set(c, n.id);
p.samples.forEach((id, i) => self.set(id, (self.get(id) ?? 0) + (p.timeDeltas[i] ?? 0)));
const name = (n) => `${n.callFrame.functionName || '(no name)'} ${n.callFrame.url.split('/').slice(-2).join('/')}:${n.callFrame.lineNumber + 1}`, own = new Map(), whole = new Map();
let all = 0;
for (const [id, t] of self) {
  all += t;
  const n = by.get(id);
  own.set(name(n), (own.get(name(n)) ?? 0) + t);
  const seen = new Set();
  for (let x = id; x !== undefined; x = up.get(x)) { const k = name(by.get(x)); if (!seen.has(k)) seen.add(k), whole.set(k, (whole.get(k) ?? 0) + t); }
}
const show = (title, m) => { console.log(`\n${title} (of ${(all / 1000).toFixed(0)} ms)`); for (const [k, t] of [...m].sort((a, b) => b[1] - a[1]).slice(0, many)) console.log(`${(t / 1000).toFixed(1).padStart(9)} ms ${((t / all) * 100).toFixed(1).padStart(5)}%  ${k}`); };
show('In the function itself', own);
show('With everything it called', whole);

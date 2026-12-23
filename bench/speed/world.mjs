// Made-up things for the memory, in the shape of the real one: short notes, lists, long summaries, and what was asked and answered.
// The same number and the same seed always give the same words, whatever version of the app is measured.
import fs from 'node:fs';
import path from 'node:path';

export const rng = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const corpus = fs.readFileSync(path.join(import.meta.dirname, 'corpus.txt'), 'utf8').split(/\s+/).filter(Boolean);
const next = new Map();
corpus.forEach((w, i) => { const n = corpus[i + 1]; if (n) (next.get(w) ?? next.set(w, []).get(w)).push(n); });
const starts = corpus.filter((w) => /^[A-Z][a-z]+$/.test(w));
const STOP = new Set('the a an and or but of to in on at is are was were be been it its this that with for from by as if you your not no so do does what when who which how can will has have had they them their there here one two all any each every more most than then out up into over only also'.split(' '));
/** Words worth asking for, as often as they are used. */
const content = corpus.map((w) => w.replace(/[^A-Za-z]/g, '').toLowerCase()).filter((w) => w.length > 3 && !STOP.has(w));
const count = new Map();
for (const w of content) count.set(w, (count.get(w) ?? 0) + 1);
export const COMMON = [...count].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([w]) => w);

const SYL = 'ka lo mi ren tor va sel dun pra ish no lum ber qua fi den gar hol ty wex zor bri cal mon'.split(' ');
const PROJECTS = ['lantern', 'harbor', 'northlight', 'billing', 'studio', 'atlas-site', 'field-notes', 'kestrel', 'juniper', 'tide', 'orchard'];
export const projects = ['general', ...PROJECTS.map((p) => `example.com/made-up/${p}`)];

export function world(seed = 7) {
  const r = rng(seed), pick = (l) => l[Math.floor(r() * l.length)], int = (a, b) => a + Math.floor(r() * (b - a + 1));
  const name = () => { const s = Array.from({ length: int(2, 3) }, () => pick(SYL)).join(''); return s[0].toUpperCase() + s.slice(1); };
  // Names, paths, amounts and ids. Some come back all the time, most only once or twice.
  const pool = Array.from({ length: 3000 }, (_, i) => (i % 5 === 0 ? `src/${name().toLowerCase()}/${name().toLowerCase()}.ts` : i % 5 === 1 ? `$${int(3, 900)}` : i % 5 === 2 ? `${name().toLowerCase()}-${int(10, 9999)}` : name()));
  const special = () => (r() < 0.2 ? r().toString(16).slice(2, 9) : pool[Math.floor(pool.length * r() ** 3)]);
  const text = (chars) => {
    const out = [];
    let w = pick(starts), n = 0, since = 0;
    while (n < chars) {
      out.push(w);
      n += w.length + 1;
      since++;
      if (r() < 0.045) { const s = special(); out.push(s); n += s.length + 1; }
      if (since > 60 && /[.!?]$/.test(w) && r() < 0.5) { out.push('\n\n'); since = 0; }
      w = r() < 0.03 ? pick(corpus) : pick(next.get(w) ?? starts);
    }
    return out.join(' ').replace(/ ?\n\n ?/g, '\n\n').slice(0, chars).trim();
  };
  // Lengths spread the way real ones do: most near the middle, a few very long.
  const long = (middle, spread, min, max) => { const g = Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r()); return Math.round(Math.min(max, Math.max(min, middle * Math.exp(g * spread)))); };
  const project = () => projects[Math.floor(projects.length * r() ** 1.8)];
  /** One thing to keep, as `addEvidence` takes it. */
  const thing = (i) => {
    const k = r(), at = Date.UTC(2026, 5, 1) + Math.floor(i * 600_000 * r()), base = { project: project(), ref: `made/${seed}/${i}`, at, author: pick(['You', 'Agent', 'Writer']), role: pick(['owner', 'agent']) };
    if (k < 0.32) return { ...base, source: 'note', title: text(50), text: text(long(800, 0.7, 120, 4000)) };
    if (k < 0.52) return { ...base, source: 'import', title: text(70), text: text(long(8000, 0.45, 2500, 24_000)) };
    if (k < 0.66) return { ...base, source: 'import', title: `List: ${text(30)}`, text: Array.from({ length: int(5, 30) }, () => `- ${text(int(30, 140))}`).join('\n') };
    return { ...base, source: 'thread', title: text(60), asked: { by: 'You', text: text(long(300, 0.8, 40, 2500)) }, text: text(long(4200, 0.8, 200, 30_000)) };
  };
  const fact = (i) => {
    const subject = `${pick(content)} ${pick(content)} ${name()}`, value = pick([`$${int(5, 400)}`, `${int(1, 28)} days`, name(), `/srv/${name().toLowerCase()}`]);
    return { project: project(), kind: pick(['decision', 'decision', 'rule', 'promise', 'lesson']), subject, statement: `${subject[0].toUpperCase()}${subject.slice(1)} is ${value}. ${text(int(40, 160))}`, value };
  };
  /** Questions of the kinds people and agents type: plain words, whole questions, names and amounts, very common words, and words with a typing mistake. */
  const questions = (n = 100) => Array.from({ length: n }, (_, i) => {
    const w = () => pick(content), k = i % 20;
    if (k < 8) return Array.from({ length: int(2, 4) }, w).join(' ');
    if (k < 12) return `What did we decide about the ${w()} ${w()} for ${pick(PROJECTS)}?`;
    if (k < 15) return `${w()} ${special()}`;
    if (k < 16) { const at = int(0, corpus.length - 5); return `"${corpus.slice(at, at + 2).join(' ').replace(/[^\w ]/g, '')}" ${w()}`; }
    if (k < 18) return Array.from({ length: 4 }, () => pick(COMMON)).join(' ');
    let x = w();
    while (x.length < 6) x = w();
    const at = int(1, x.length - 2);
    return `${x.slice(0, at)}${x[at + 1]}${x[at]}${x.slice(at + 2)} ${w()}`; // two letters the wrong way round
  });
  return { text, thing, fact, questions, name, int, pick, r };
}

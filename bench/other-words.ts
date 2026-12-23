// Do other ways to ask, saved with each decision, help? Same worlds, questions and scoring rule as bench/run.ts, asked twice:
// with nothing extra, then with the lines of each of three writers. None of the writers saw a question or this project.
//   node bench/other-words.ts
// Fresh questions (other blind writers): five wordings per subject, and nearby questions whose answer is not in memory.
// The three-quarters rule in matchFacts was picked after seeing FRESH. FRESH 2 was first run after that and changed nothing.
import { readFileSync } from 'node:fs';
import { Db } from '../src/core/db.ts';
import { Bank, bankMigrations } from '../src/bank/bank.ts';
import { norm } from '../src/bank/text.ts';
import { makeWorld, type World } from './world.ts';

type Lines = Record<string, string[]>;
type Fresh = Record<string, { same: string[]; near: string[] }>;
const data = JSON.parse(readFileSync(new URL('./other-words.json', import.meta.url), 'utf8')) as { writers: Lines[]; fresh: Fresh; fresh2: Fresh };
// The same test for "holds the right value" as bench/run.ts.
const has = (text: string, v: string) => new RegExp(`(?<![\\p{L}\\p{N}])${norm(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(norm(text));

function build(w: World, lines: Lines | null) {
  const clock = { t: 0 };
  const bank = new Bank(new Db(':memory:', bankMigrations), { emit() {} }, { now: () => clock.t, zone: () => 'UTC' });
  for (const p of w.projects) bank.ensureProject(p);
  bank.db.tx(() => {
    for (const p of [...w.passages].sort((a, b) => a.at - b.at)) {
      clock.t = p.at;
      const ev = bank.addEvidence({ project: p.project, source: p.source, ref: p.ref, author: p.author, role: p.role, at: p.at, text: p.text })!;
      if (p.settle) bank.settle({ project: p.project, ...p.settle, evidenceId: ev.id, quote: p.settle.statement.replace(/^./, (c) => c.toLowerCase()), asks: lines?.[p.settle.subject] });
    }
  });
  clock.t = w.now;
  return (q: string, project: string) => {
    const a = bank.ask(q, { projects: [project] });
    return a.state === 'unknown' ? null : a.fact ? `${a.fact.value ?? ''} ${a.fact.statement}` : a.history[0]?.statement ?? a.sentence;
  };
}

const NAMES = ['reworded: right', 'reworded: wrong answer', 'exact/history: right', 'unknown: answered', 'FRESH reworded: right', 'FRESH reworded: wrong answer', 'FRESH unknown: answered', 'FRESH nearby: answered', 'FRESH 2 reworded: right', 'FRESH 2 reworded: wrong answer', 'FRESH 2 unknown: answered', 'FRESH 2 nearby: answered'];
function run(w: World, lines: Lines | null) {
  const ask = build(w, lines), t = NAMES.map(() => [0, 0] as [number, number]);
  const add = (i: number, hit: boolean) => (t[i]![1]++, hit && t[i]![0]++);
  for (const q of w.questions) {
    const a = ask(q.q, q.project), right = !!a && !!q.gold && has(a, q.gold);
    if (q.kind === 'reworded') add(0, right), add(1, !!a && !right);
    else if (q.gold) add(2, right);
    else add(3, !!a);
  }
  for (const [k, set] of [data.fresh, data.fresh2].entries()) for (const p of w.projects) for (const [subject, f] of Object.entries(set)) {
    const cur = w.passages.filter((x) => x.project === p.key && x.settle?.subject === subject).sort((a, b) => b.at - a.at)[0]?.settle;
    for (const q of f.same) {
      const a = ask(q, p.key), right = !!a && !!cur && has(a, cur.value);
      if (cur) add(4 + k * 4, right), add(5 + k * 4, !!a && !right);
      else add(6 + k * 4, !!a);
    }
    for (const q of f.near) add(7 + k * 4, !!ask(q, p.key));
  }
  return t;
}

for (const w of [makeWorld('Tuning world', 11, { projects: 5, split: 0 }), makeWorld('Held-out world 1', 29, { projects: 5, split: 1 }), makeWorld('Held-out world 2', 83, { projects: 5, split: 1, offset: 21 })]) {
  const cols = [run(w, null), ...data.writers.map((l) => run(w, l))];
  console.log(`\n## ${w.name}\n\n| ${'Measure'.padEnd(30)} | Without       | Writer 1      | Writer 2      | Writer 3      |\n|---|---|---|---|---|`);
  NAMES.forEach((n, i) => console.log(`| ${n.padEnd(30)} | ${cols.map((c) => `${((100 * c[i]![0]) / c[i]![1]).toFixed(0).padStart(3)}% (${c[i]![0]}/${c[i]![1]})`.padEnd(13)).join(' | ')} |`));
}

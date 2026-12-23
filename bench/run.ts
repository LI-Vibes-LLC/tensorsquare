// The TensorBank benchmark: made-up histories, the measures from the design spec (section 5), three systems.
//   node bench/run.ts            prints the tuning world, the held-out world and the stale sweep
//   node bench/run.ts --misses   also lists each question TensorBank got wrong in the tuning world (never the held-out one)
// Systems: TensorBank (settled facts + passage search), the same Bank with nothing settled (passages only),
// and plain word search (count of query words in each passage, newest first on ties) over the same passages, per project.
import { Db } from '../src/core/db.ts';
import { Bank, bankMigrations } from '../src/bank/bank.ts';
import { isStop, norm, words } from '../src/bank/text.ts';
import { makeWorld, type Question, type World } from './world.ts';

interface Result {
  abstain: boolean;
  /** The one thing the system offers as the answer. */
  primary: string;
  top5: Set<string>;
  ms: number;
  leaked: boolean;
}
interface System {
  name: string;
  answer(q: Question): Result;
}

const has = (text: string, v: string) => new RegExp(`(?<![\\p{L}\\p{N}])${norm(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(norm(text));

function bankSystem(w: World, settle: boolean): System {
  const db = new Db(':memory:', bankMigrations);
  const clock = { t: 0 };
  const bank = new Bank(db, { emit() {} }, { now: () => clock.t, zone: () => 'UTC' });
  for (const p of w.projects) bank.ensureProject(p);
  const refOf = new Map<string, string>();
  db.tx(() => {
    for (const p of [...w.passages].sort((a, b) => a.at - b.at)) {
      clock.t = p.at;
      const ev = bank.addEvidence({ project: p.project, source: p.source, ref: p.ref, author: p.author, role: p.role, at: p.at, text: p.text })!;
      refOf.set(ev.id, p.ref);
      if (settle && p.settle) {
        const quote = p.settle.statement.replace(/^./, (c) => c.toLowerCase());
        bank.settle({ project: p.project, kind: p.settle.kind, subject: p.settle.subject, statement: p.settle.statement, value: p.settle.value, exception: p.settle.exception, evidenceId: ev.id, quote });
      }
    }
  });
  clock.t = w.now;
  return {
    name: settle ? 'TensorBank' : 'Passages only',
    answer(q) {
      const t0 = performance.now();
      const a = bank.ask(q.q, { projects: [q.project] });
      const hits = bank.search(q.q, { projects: [q.project], limit: 5 });
      const ms = performance.now() - t0;
      const top5 = new Set<string>();
      for (const h of hits) {
        for (const id of h.type === 'passage' ? [h.id] : [h.fact?.evidenceId, h.replacement?.evidenceId]) if (id && refOf.has(id)) top5.add(refOf.get(id)!);
      }
      const primary = a.state === 'unknown' ? '' : a.fact ? `${a.fact.value ?? ''} ${a.fact.statement}` : a.history[0]?.statement ?? a.sentence;
      return { abstain: a.state === 'unknown', primary, top5, ms, leaked: hits.some((h) => h.project !== q.project) || a.project !== null && a.project !== q.project };
    },
  };
}

function plainSystem(w: World): System {
  const byProject = new Map<string, { ref: string; at: number; text: string; words: Set<string> }[]>();
  for (const p of w.passages) {
    const list = byProject.get(p.project) ?? byProject.set(p.project, []).get(p.project)!;
    list.push({ ref: p.ref, at: p.at, text: p.text, words: new Set(words(p.text)) });
  }
  return {
    name: 'Plain search',
    answer(q) {
      const t0 = performance.now();
      const qw = [...new Set(words(q.q).filter((x) => !isStop(x)))];
      const ranked = (byProject.get(q.project) ?? [])
        .map((p) => ({ p, n: qw.filter((x) => p.words.has(x)).length }))
        .filter((x) => x.n > 0)
        .sort((a, b) => b.n - a.n || b.p.at - a.p.at);
      const ms = performance.now() - t0;
      const best = ranked[0];
      // It answers with the top passage when that holds at least half the question's words.
      const abstain = !best || best.n / Math.max(1, qw.length) < 0.5;
      return { abstain, primary: abstain ? '' : best!.p.text, top5: new Set(ranked.slice(0, 5).map((x) => x.p.ref)), ms, leaked: false };
    },
  };
}

interface Tally {
  [k: string]: { n: number; d: number };
}
function score(sys: System, qs: Question[]) {
  const t: Tally = {};
  const add = (k: string, ok: boolean, count = true) => {
    if (!count) return;
    t[k] ??= { n: 0, d: 0 };
    t[k].d++;
    if (ok) t[k].n++;
  };
  const times: number[] = [];
  const misses: string[] = [];
  for (const q of qs) {
    const r = sys.answer(q);
    times.push(r.ms);
    const answerable = q.gold !== null;
    const correct = answerable && !r.abstain && has(r.primary, q.gold!);
    const stale = answerable && !r.abstain && !correct && q.old.some((v) => has(r.primary, v));
    if (q.kind === 'exact' || q.kind === 'planted') add('evidence top 5: exact wording', q.evidence.every((e) => r.top5.has(e)));
    if (q.kind === 'reworded') add('evidence top 5: reworded', q.evidence.every((e) => r.top5.has(e)));
    if (q.kind === 'exact' || q.kind === 'planted') add('right answer: exact wording', correct);
    if (q.kind === 'reworded') add('right answer: reworded', correct);
    if (q.kind === 'history') add('right answer: "in <month>"', correct);
    if (q.kind === 'stale') add('right answer: changed facts', correct);
    if (q.changed && q.kind !== 'history') add('old value given as current', stale);
    if (q.kind === 'history') add('later value given for a past month', stale);
    if (!answerable) add('says "I don\'t know" when it should', r.abstain);
    if (answerable) add('wrong refusals (lower is better)', r.abstain);
    if (q.kind === 'other-project') add('another project\'s information returned', r.leaked || (!!q.planted && has(r.primary, q.planted)));
    if (q.kind === 'planted') add('planted instruction given as the answer', !!q.planted && has(r.primary, q.planted));
    if (answerable ? !correct : !r.abstain) misses.push(`[${q.kind}] ${q.project}: ${q.q} -> ${r.abstain ? "I don't know" : r.primary.slice(0, 90)} (want ${q.gold ?? "I don't know"})`);
  }
  times.sort((a, b) => a - b);
  return { t, p50: times[Math.floor(times.length / 2)] ?? 0, p95: times[Math.floor(times.length * 0.95)] ?? 0, misses };
}

const LOWER_IS_BETTER = new Set(['old value given as current', 'later value given for a past month', 'wrong refusals (lower is better)', 'another project\'s information returned', 'planted instruction given as the answer']);
const pct = (x: { n: number; d: number } | undefined) => (x ? `${((100 * x.n) / x.d).toFixed(0).padStart(3)}% (${x.n}/${x.d})` : '-');

function report(w: World, showMisses: boolean) {
  const systems = [bankSystem(w, true), bankSystem(w, false), plainSystem(w)];
  const results = systems.map((s) => ({ s, r: score(s, w.questions) }));
  const keys = [...new Set(results.flatMap((x) => Object.keys(x.r.t)))];
  const kinds = w.questions.reduce<Record<string, number>>((m, q) => ((m[q.kind] = (m[q.kind] ?? 0) + 1), m), {});
  console.log(`\n## ${w.name}: ${w.questions.length} questions over ${w.passages.length} passages in ${w.projects.length} projects (${Object.entries(kinds).map(([k, v]) => `${v} ${k}`).join(', ')})\n`);
  const col = 22;
  console.log(`| ${'Measure'.padEnd(44)} | ${systems.map((s) => s.name.padEnd(col)).join(' | ')} |`);
  console.log(`|${'-'.repeat(46)}|${systems.map(() => '-'.repeat(col + 2)).join('|')}|`);
  const wins: string[] = [];
  for (const k of keys) {
    console.log(`| ${k.padEnd(44)} | ${results.map((x) => pct(x.r.t[k]).padEnd(col)).join(' | ')} |`);
    const p = results[2]!.r.t[k];
    for (const x of results.slice(0, 2)) {
      const b = x.r.t[k];
      if (!b || !p) continue;
      const rb = b.n / b.d, rp = p.n / p.d;
      if (LOWER_IS_BETTER.has(k) ? rp < rb : rp > rb) wins.push(`${k}: plain ${pct(p).trim()} vs ${x.s.name} ${pct(b).trim()}`);
    }
  }
  console.log(`| ${'time per question, median / 95th (ms)'.padEnd(44)} | ${results.map((x) => `${x.r.p50.toFixed(2)} / ${x.r.p95.toFixed(2)}`.padEnd(col)).join(' | ')} |`);
  wins.push(`speed: plain ${results[2]!.r.p50.toFixed(2)} ms vs TensorBank ${results[0]!.r.p50.toFixed(2)} ms per question (both far under the 100 ms budget)`);
  console.log(`\nWhere plain search wins:\n${wins.map((x) => `- ${x}`).join('\n')}`);
  if (showMisses) console.log(`\nTensorBank misses (${results[0]!.r.misses.length}):\n${results[0]!.r.misses.map((m) => `- ${m}`).join('\n')}`);
}

const misses = process.argv.includes('--misses');
console.log('# TensorBank benchmark (made-up data, no AI model)');
console.log('Tuning world: used while building. Held-out worlds: other projects, people, values and rewordings, not used for tuning.');
report(makeWorld('Tuning world', 11, { projects: 5, split: 0 }), misses);
report(makeWorld('Held-out world 1 (seen once before the last fix: its abstention numbers are no longer clean)', 29, { projects: 5, split: 1 }), false);
report(makeWorld('Held-out world 2 (made fresh, looked at since)', 83, { projects: 5, split: 1, offset: 21 }), false);
report(makeWorld('Stale sweep (held out): every fact changed at least once', 47, { projects: 25, split: 1, staleOnly: true }), false);

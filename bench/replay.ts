// The second try: what happens after the owner picks the right subject once for each question TensorBank did not know.
//   node bench/replay.ts            the pick alone
//   node bench/replay.ts --both     the pick together with the other ways to ask of each writer (bench/other-words.json)
//                                   and the everyday questions of the second fresh set, which nothing was tuned on
// Same worlds as bench/run.ts, everything settled. The stand-in owner picks only from the close subjects that were shown,
// and only when one of them holds the right value; it never picks for a question whose right answer is "I don't know".
import { readFileSync } from 'node:fs';
import { Db } from '../src/core/db.ts';
import { Bank, bankMigrations } from '../src/bank/bank.ts';
import { norm } from '../src/bank/text.ts';
import { makeWorld, type Question, type World } from './world.ts';

const has = (text: string, v: string) => new RegExp(`(?<![\\p{L}\\p{N}])${norm(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(norm(text));

type Lines = Record<string, string[]>;
const data = JSON.parse(readFileSync(new URL('./other-words.json', import.meta.url), 'utf8')) as { writers: Lines[]; fresh2: Record<string, { same: string[]; near: string[] }> };
function load(w: World, lines: Lines | null): Bank {
  const clock = { t: 0 };
  const db = new Db(':memory:', bankMigrations);
  const bank = new Bank(db, { emit() {} }, { now: () => clock.t, zone: () => 'UTC' });
  for (const p of w.projects) bank.ensureProject(p);
  db.tx(() => {
    for (const p of [...w.passages].sort((a, b) => a.at - b.at)) {
      clock.t = p.at;
      const ev = bank.addEvidence({ project: p.project, source: p.source, ref: p.ref, author: p.author, role: p.role, at: p.at, text: p.text })!;
      if (p.settle) bank.settle({ project: p.project, ...p.settle, evidenceId: ev.id, quote: p.settle.statement.replace(/^./, (c) => c.toLowerCase()), asks: lines?.[p.settle.subject] });
    }
  });
  clock.t = w.now;
  return bank;
}

const total = { missed: 0, shown: 0, second: 0, kept: 0, right: 0, unknown: 0, gained: 0, cross: 0, crossGained: 0, wrong: 0, listed: 0 };
function replay(w: World, lines: Lines | null = null) {
  const bank = load(w, lines);
  const ask = (q: string, project: string) => {
    const a = bank.ask(q, { projects: [project] });
    return { a, close: a.close ?? [], text: a.state === 'unknown' ? '' : a.fact ? `${a.fact.value ?? ''} ${a.fact.statement}` : a.history[0]?.statement ?? a.sentence };
  };
  const ok = (q: Question) => { const r = ask(q.q, q.project); return r.a.state !== 'unknown' && has(r.text, q.gold!); };
  const answerable = w.questions.filter((q) => q.gold !== null), unknown = w.questions.filter((q) => q.gold === null);
  const right = answerable.filter(ok), missed = answerable.filter((q) => ask(q.q, q.project).a.state === 'unknown');
  // Every reworded question, put to each project that has no such subject: a wording learned in one project must not answer in another.
  const reworded = [...new Set(w.questions.filter((q) => q.kind === 'reworded').map((q) => q.q))];
  const cross = reworded.flatMap((q) => w.projects.filter((p) => !w.questions.some((x) => x.project === p.key && x.q === q)).map((p) => ({ q, project: p.key })));
  const quiet = (l: { q: string; project: string }[]) => l.filter((x) => ask(x.q, x.project).a.state === 'unknown');
  const quietUnknown = quiet(unknown), quietCross = quiet(cross);
  let shown = 0;
  for (const q of missed) {
    const close = ask(q.q, q.project).close;
    total.listed += close.length;
    const pick = close.find((c) => has(bank.fact(c.id)!.value ?? '', q.gold!));
    if (!pick) { console.log(`  not offered: [${q.project}] ${q.q}`); continue; }
    shown++;
    bank.learn(q.q, pick.id);
  }
  const second = missed.filter(ok).length, kept = right.filter(ok).length;
  const wrong = missed.filter((q) => ask(q.q, q.project).a.state !== 'unknown' && !ok(q)).length;
  const gained = quietUnknown.length - quiet(quietUnknown).length, crossGained = quietCross.length - quiet(quietCross).length;
  console.log(`${w.name}: not known at first ${missed.length}, right subject shown ${shown}, right the second time ${second}, wrong the second time ${wrong}; still right ${kept}/${right.length}; unknown questions that gained an answer ${gained}/${quietUnknown.length}; same wording in a project without that subject that gained one ${crossGained}/${quietCross.length}`);
  for (const [k, v] of Object.entries({ missed: missed.length, shown, second, kept, right: right.length, unknown: quietUnknown.length, gained, cross: quietCross.length, crossGained, wrong })) total[k as keyof typeof total] += v;
}
const worlds = [makeWorld('Tuning world', 11, { projects: 5, split: 0 }), makeWorld('Held-out world 1', 29, { projects: 5, split: 1 }), makeWorld('Held-out world 2', 83, { projects: 5, split: 1, offset: 21 })];
const sum = () => console.log(`All: right the second time ${total.second}/${total.missed} (subject shown ${total.shown}/${total.missed}, ${(total.listed / Math.max(1, total.missed)).toFixed(1)} subjects shown on average), wrong ${total.wrong}, still right ${total.kept}/${total.right}, unknown that gained an answer ${total.gained}/${total.unknown}, other projects ${total.crossGained}/${total.cross}`);

/** Everyday questions, first try and after one pick each. A pick must change nothing for the nearby questions, which have no answer. */
function everyday(w: World, lines: Lines | null, name: string) {
  const bank = load(w, lines), t = { asked: 0, first: 0, wrong: 0, shown: 0, second: 0, wrong2: 0, near: 0, near1: 0, near2: 0 };
  const said = (q: string, project: string) => { const a = bank.ask(q, { projects: [project] }); return { close: a.close ?? [], text: a.state === 'unknown' ? null : a.fact ? `${a.fact.value ?? ''} ${a.fact.statement}` : a.history[0]?.statement ?? a.sentence }; };
  const same: { q: string; project: string; gold: string }[] = [], near: { q: string; project: string }[] = [];
  for (const p of w.projects) for (const [subject, f] of Object.entries(data.fresh2)) {
    const cur = w.passages.filter((y) => y.project === p.key && y.settle?.subject === subject).sort((m, n) => n.at - m.at)[0]?.settle;
    if (cur) same.push(...f.same.map((q) => ({ q, project: p.key, gold: cur.value })));
    near.push(...f.near.map((q) => ({ q, project: p.key })));
  }
  t.asked = same.length; t.near = near.length;
  for (const n of near) if (said(n.q, n.project).text !== null) t.near1++;
  for (const s of same) {
    const r = said(s.q, s.project);
    if (r.text !== null) { if (has(r.text, s.gold)) t.first++; else t.wrong++; continue; }
    const pick = r.close.find((c) => has(bank.fact(c.id)!.value ?? '', s.gold));
    if (pick) (t.shown++, bank.learn(s.q, pick.id));
  }
  for (const s of same) { const r = said(s.q, s.project); if (r.text !== null) { if (has(r.text, s.gold)) t.second++; else t.wrong2++; } }
  for (const n of near) if (said(n.q, n.project).text !== null) t.near2++;
  console.log(`| ${name.padEnd(8)} | ${t.first}/${t.asked} | ${t.shown} | ${t.second}/${t.asked} | ${t.wrong} then ${t.wrong2} | ${t.near1} then ${t.near2} of ${t.near} |`);
}

console.log('# The second try (made-up data, no AI model)');
if (!process.argv.includes('--both')) { for (const w of worlds) replay(w); sum(); }
else {
  for (const [i, l] of data.writers.entries()) {
    console.log(`\n## With the lines of writer ${i + 1}`);
    for (const k of Object.keys(total)) total[k as keyof typeof total] = 0;
    for (const w of worlds) replay(w, l);
    sum();
  }
  for (const w of worlds) {
    console.log(`\n## ${w.name}, everyday questions\n\n| Lines    | Right at once | Right one shown | Right after one pick | Wrong answers | Nearby question answered |\n|---|---|---|---|---|---|`);
    everyday(w, null, 'None');
    data.writers.forEach((l, i) => everyday(w, l, `Writer ${i + 1}`));
  }
}

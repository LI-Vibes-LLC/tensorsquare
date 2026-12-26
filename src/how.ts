// "How do I do that here?" One answer for an agent and for the Ctrl K box: the part of the guides that fits, where to press, and the actions that do it.
// No model and no index on the disk: the guides are 80 KB, read when somebody asks for the first time and let go after a while.
import fs from 'node:fs';
import path from 'node:path';
import { canon, words } from './bank/text.ts';
import { ACTS, AREAS, LOOKS } from './catalog.ts';

interface Part { file: string; title: string; text: string; bag: Map<string, number> }
export interface Doing { name: string; title: string; at: string; look: boolean }
export interface Found { guides: { file: string; title: string; text: string }[]; doing: Doing[] }

/** Words that say nothing about what somebody wants. Not the list the memory uses: there "rule" and "set" are such words, and here they are the question. */
const NOT = new Set(('a an the and or but of to in on at by for from with without into out up it its is are be was were am do does did done how where when what which who why can could would should will may might i me my mine you your yours we our they their this that these those there here ' +
  'all any some so than then too very just also again not no make made makes get got put use want need have has had let see look like way possible please square tensorsquare tensorbank app button press click thing things something somebody one').split(' '));
const stem = (w: string) => (w.length > 4 ? w.replace(/(?:ing|ed|es|s|ly)$/, '') : w), JOIN: [RegExp, string][] = [[/\bback(?:ing)? up\b/gi, 'backup'], [/\bset(?:ting)? up\b/gi, 'setup'], [/\bmobile\b|\biphone\b|\bandroid\b/gi, 'phone'], [/\b(?:turn|switch)(?:ing)? (?:on|off)\b/gi, 'switch'], [/\bdowngrad\w*\b|\broll(?:ing)? ?back\b/gi, 'going back version'], [/\bupgrad\w*\b/gi, 'update version']];
const terms = (s: string) => words(JOIN.reduce((t, [a, b]) => t.replace(a, b), s)).filter((w) => !NOT.has(w)).map((w) => stem(canon(w)));
const count = (l: string[]) => l.reduce((m, w) => m.set(w, (m.get(w) ?? 0) + 1), new Map<string, number>());

export class Guides {
  private readonly dir: string;
  private parts: Part[] | null = null;
  private rest: NodeJS.Timeout | null = null;
  constructor(dir: string) { this.dir = dir; }
  private all(): Part[] {
    if (this.rest) clearTimeout(this.rest);
    this.rest = setTimeout(() => { this.parts = null; }, 10 * 60_000).unref();
    return (this.parts ??= this.read());
  }
  private read(): Part[] {
    let files: string[] = [];
    try { files = fs.readdirSync(this.dir).filter((f) => f.endsWith('.md')).sort(); } catch { /* a copy without its guides still knows its actions */ }
    return files.flatMap((f) => {
      const text = fs.readFileSync(path.join(this.dir, f), 'utf8').replace(/\r/g, ''), name = /^# (.+)$/m.exec(text)?.[1] ?? f;
      return text.split(/^(?=#{1,3} )/m).map((s) => {
        const head = /^#+ (.+)\n?/.exec(s)?.[1] ?? name, body = s.replace(/^#+ .+\n?/, '').trim(), title = head === name ? name : `${name}: ${head}`;
        const bag = count(terms(body));
        for (const w of terms(title)) bag.set(w, (bag.get(w) ?? 0) + 6);
        return { file: f, title, text: body, bag };
      }).filter((p) => p.text.length > 40);
    });
  }
  /** The parts of one guide that share at least two rare words with this, the nearest first. For something that has to fit, and not only come nearest. */
  near(text: string, file: string, most = 2): { title: string; text: string }[] {
    const want = [...new Set(terms(text))], parts = this.all().filter((p) => p.file === file && p.title.includes(': ')); // not what stands above the first heading
    return parts.map((p) => ({ p, n: want.filter((w) => p.bag.has(w) && parts.filter((x) => x.bag.has(w)).length <= Math.max(1, parts.length / 3)).length })).filter((x) => x.n >= 2).sort((a, b) => b.n - a.n).filter((x, _, l) => x.n > l[0]!.n * 0.6).slice(0, most).map(({ p }) => ({ title: p.title.replace(/^[^:]+: /, ''), text: p.text }));
  }
  /** `least`: how much of the question something has to share. */
  find(question: string, guides = 2, most = 6): Found {
    const want = [...new Set(terms(question))], parts = this.all();
    if (!want.length) return { guides: [], doing: [] };
    const doings = [...Object.entries(ACTS).map(([name, a]) => ({ name, a, look: false })), ...Object.entries(LOOKS).map(([name, a]) => ({ name, a, look: true }))]
      .map((x) => ({ ...x, bag: count([...terms(x.a.title), ...terms(x.a.title), ...terms(`${x.a.also ?? ''} ${x.name.replace('/', ' ')} ${AREAS[x.a.area].name}`)]) }));
    // A word that stands everywhere says little about where to look.
    const rare = (bags: Map<string, number>[]) => { const by = new Map(want.map((w) => [w, Math.log(1 + bags.length / (1 + bags.filter((b) => b.has(w)).length))])); return (b: Map<string, number>, cap: number) => want.reduce((n, w) => n + (b.has(w) ? by.get(w)! * (1 + Math.min(cap, b.get(w)!) / cap) : 0), 0); };
    const g = rare(parts.map((p) => p.bag)), d = rare(doings.map((x) => x.bag));
    const top = <T extends { bag: Map<string, number> }>(l: T[], s: (b: Map<string, number>, cap: number) => number, cap: number, n: number) => { const all = l.map((x) => ({ x, s: s(x.bag, cap) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s); return all.filter((x) => x.s > all[0]!.s * 0.55).slice(0, n).map((x) => x.x); };
    return {
      guides: top(parts, g, 8, guides).map(({ file, title, text }) => ({ file, title, text })),
      doing: top(doings, d, 3, most).map(({ name, a, look }) => ({ name, title: a.title, at: a.at ?? AREAS[a.area].at, look })),
    };
  }
}

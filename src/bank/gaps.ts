// What agents asked and TensorBank could not answer. The best list there is of what to settle next. No model: the same question in other words is
// joined by the words it shares. Nothing here is an answer, and a line leaves by itself once TensorBank can answer it.
import type { Db } from '../core/db.ts';
import { id, sha } from '../core/util.ts';
import { canon, isStop, words } from './text.ts';

/** One subject: the look that reads best, and the others that share its rarest word (`also`), so a wrong join can be seen and does no harm. */
export interface Gap { id: string; ids: string[]; project: string; text: string; also: string[]; n: number; tasks: number; first: number; last: number }
const DAY = 86_400_000, KEEP = 30 * DAY, MOST = 400, SHARED = 5;
/** The words that say what it is about, each in one form, so "ports" and "port" are one word. */
export const about = (q: string): string[] => [...new Set(words(q).filter((w) => !isStop(w)).map((w) => canon(w)).map((w) => (w.length > 4 ? w.replace(/(?:ies)$/, 'y').replace(/(?:ing|ed|es|s)$/, '') : w)))].sort();
/** Half of all their words, or two thirds of the shorter one if that is two words or more: "api rate limit" and "rate limit requests per minute" are one question. */
const alike = (a: string[], b: string[]) => { const both = a.filter((w) => b.includes(w)).length; return both > 0 && (both / (a.length + b.length - both) >= 0.5 || (both >= 2 && both / Math.min(a.length, b.length) >= 0.66)); };

export class Gaps {
  private readonly db: Db;
  private readonly now: () => number;
  constructor(db: Db, now: () => number = Date.now) { this.db = db; this.now = now; }
  /** One look that came back empty. `task` tells two tasks apart and is kept as a digest. */
  add(project: string, text: string, task: string): void {
    const about_ = about(text), at = this.now(), who = sha(task).slice(0, 10);
    if (!about_.length || text.length > 300) return;
    const same = this.db.all('SELECT * FROM bank_gaps WHERE project = ? ORDER BY last DESC', project).find((g) => alike(about_, JSON.parse(g.words)));
    if (!same) this.db.run('INSERT INTO bank_gaps(id, project, text, words, n, tasks, first, last) VALUES(?,?,?,?,1,?,?,?)', id('gap'), project, text, JSON.stringify(about_), JSON.stringify([who]), at, at);
    else {
      const tasks = JSON.parse(same.tasks) as string[];
      // The version that reads most like a question is the one the owner sees.
      const better = /\?\s*$/.test(text) && !/\?\s*$/.test(same.text) ? text : same.text;
      this.db.run('UPDATE bank_gaps SET n = n + 1, last = ?, text = ?, tasks = ? WHERE id = ?', at, better, JSON.stringify([...new Set([...tasks, who])].slice(-20)), same.id);
    }
    this.db.run('DELETE FROM bank_gaps WHERE last < ? OR id IN (SELECT id FROM bank_gaps ORDER BY last DESC LIMIT -1 OFFSET ?)', at - KEEP, MOST);
  }
  /** The ones worth an answer first: asked by the most tasks, then most often. `known`: can it be answered by now? Then it goes. */
  list(known: (g: { project: string; text: string }) => boolean = () => false): Gap[] {
    const rows = this.db.all('SELECT * FROM bank_gaps WHERE gone = 0 ORDER BY last DESC LIMIT 60').filter((g) => !known({ project: g.project, text: g.text }) || (this.drop([g.id]), false)).map((g) => ({ ...g, w: JSON.parse(g.words) as string[], t: JSON.parse(g.tasks) as string[] })) as any[];
    const by = new Map<string, any[]>(), count = new Map<string, number>(), at = (g: any, w: string) => `${g.project}\u0000${w}`;
    for (const g of rows) for (const w of g.w) count.set(at(g, w), (count.get(at(g, w)) ?? 0) + 1);
    // Each goes with those that share a word, as long as that word is not in many of them: then it says nothing.
    for (const g of rows) {
      const w = (g.w as string[]).map((x) => at(g, x)).filter((x) => count.get(x)! > 1 && count.get(x)! <= SHARED).sort((a, b) => count.get(b)! - count.get(a)! || a.length - b.length)[0] ?? g.id;
      by.set(w, [...(by.get(w) ?? []), g]);
    }
    return [...by.values()].map((l) => {
      const best = l.find((g) => /\?\s*$/.test(g.text)) ?? l[0];
      return { id: best.id, ids: l.map((g) => g.id), project: best.project, text: best.text, also: l.filter((g) => g !== best).map((g) => g.text), n: l.reduce((n, g) => n + g.n, 0), tasks: new Set(l.flatMap((g) => g.t)).size, first: Math.min(...l.map((g) => g.first)), last: Math.max(...l.map((g) => g.last)) };
    }).sort((a, b) => b.tasks - a.tasks || b.n - a.n || b.last - a.last);
  }
  /** Not for the owner to say. It is not shown again, however often it is asked, until nobody asks for a month. */
  letGo(ids: string[]): void { for (const x of ids) this.db.run('UPDATE bank_gaps SET gone = 1 WHERE id = ?', x); }
  drop(ids: string[]): void { for (const x of ids) this.db.run('DELETE FROM bank_gaps WHERE id = ?', x); }
  /** Forgotten words do not stay here either. */
  scrub(hit: (text: string) => boolean): number {
    let n = 0;
    for (const g of this.db.all('SELECT id, text FROM bank_gaps')) if (hit(g.text)) { this.drop([g.id]); n++; }
    return n;
  }
}

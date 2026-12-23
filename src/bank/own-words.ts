// An agent proposes something for the memory. Which sentence of the owner's, in that same task, does it rest on? By shared words only: it is shown as a reminder of what was typed, and never taken for a proof.
import { canon, isStop, words } from './text.ts';

const stem = (w: string) => (w.length > 4 ? w.replace(/(?:ing|ed|es|s|ly)$/, '') : w);
const about = (s: string) => new Set(words(s).filter((w) => !isStop(w)).map((w) => stem(canon(w))));
/** The best sentence, or null when none shares half of the statement's words and at least two. */
export function ownWords(statement: string, said: string[]): string | null {
  const want = about(statement);
  let best: string | null = null, most = 0;
  for (const text of said) for (const s of text.split(/(?<=[.!?])\s+|\n+/)) {
    const t = s.trim();
    if (t.length < 8 || t.length > 600) continue;
    const has = about(t), both = [...want].filter((w) => has.has(w)).length, score = both / want.size;
    if (both >= 2 && score >= 0.5 && score > most) (best = t), (most = score);
  }
  return best;
}

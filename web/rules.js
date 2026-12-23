// Finds the rules in a pasted CLAUDE.md, AGENTS.md or plain list. Rules only, and the owner ticks what counts.
const RULE = /\b(?:never|always|do not|don't|must|avoid|prefer|only|should|use|no|keep|ensure|make sure|ask|run|write|add|follow|include)\b/i, NOISE = /^(?:see|example|e\.g\.|note)\b|:\s*$|^https?:|^`[^`]+`\s*(?:-|–|:)?\s*[^.]{0,40}$/i;
export function rulesIn(text) {
  const seen = new Set(), out = [], flat = (s) => s.replace(/\*\*|__/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim();
  // A line that goes on below its first one, set in under it, is one rule.
  const lines = String(text).replace(/```[\s\S]*?(?:```|$)/g, '\n').replace(/(\n\s*(?:[-*+]|\d+[.)])\s[^\n]*)((?:\n[ \t]{2,}(?![-*+]\s|\d+[.)]\s)\S[^\n]*)+)/g, (_, a, b) => a + b.replace(/\n\s*/g, ' ')).split(/\r?\n/), listed = lines.some((l) => /^\s*(?:[-*+]|\d+[.)])\s+/.test(l));
  let head = '';
  for (const l of lines) {
    const h = /^#+\s+(.*)$/.exec(l);
    if (h) { head = flat(h[1]); continue; }
    // In a file with lists the rules are in the lists. In plain lines each line is one.
    if (listed && !/^\s*(?:[-*+]|\d+[.)])\s+/.test(l)) continue;
    const t = flat(l.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ x]\]\s+)?/, ''));
    if (t.length < 12 || t.length > 400 || !RULE.test(t) || NOISE.test(t) || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push({ statement: /[.!?)`]$/.test(t) ? t : `${t}.`, about: subject(t, head) });
  }
  return out.slice(0, 80);
}
/** What a rule is about, for its title: its first words that say something. */
function subject(t, head) {
  const w = t.replace(/[`"“”]/g, '').split(/[.:;,(]/)[0].split(' ').filter((x) => x), s = w.slice(0, 8).join(' ');
  return (s.length > 12 ? s : `${head ? `${head}: ` : ''}${s}`).slice(0, 110);
}
/** One after the other. Two rules can start with the same words: the second then has its whole sentence as its title. The very same rule is not settled twice. Says how many are new. */
export async function settleAll(rules, settle) {
  let n = 0;
  for (const r of rules) for (const about of [r.about, r.statement.slice(0, 110)]) try {
    await settle(about, r.statement);
    n++;
    break;
  } catch (e) {
    if (e.status !== 409) throw e;
    if (e.message.includes(`"${r.statement}"`)) break;
  }
  return n;
}
/** What a sentence is about, for its title: what stands before the verb, or the first words of an order. The owner can change it. */
const VERB = /^(?:is|are|was|were|be|has|have|had|may|must|can|cannot|can't|will|should|do|does|don't|doesn't|lasts?|costs?|goes|go|comes?|ends?|starts?|begins?|takes?|uses?|runs?|shows?|holds?|keeps?|gets?|gives?|stays?|needs?|happens?|closes?|opens?|answers?|sends?|works?|lives?|belongs?|means|says?|reads?|writes?|supports?|allows?|contains?|looks?|remains?|ships?|restarts?|expires?|becomes?|changes?)$/i, ORDER = /^(?:never|always|do|don't|no|only|use|keep|ask|run|write|add|avoid|make|put|show|call|say|send|commit|push|deploy|release|test|check|prefer|follow|leave|start|stop|install|store|give|take|let|when|before|after|if|we|nobody|everybody|people)$/i, NUMBER = /^[$£€]?\d/;
export function titleOf(sentence) {
  const w = String(sentence).replace(/["“”`]/g, '').split(/[.:;!?]\s|\n/)[0].trim().split(/\s+/).filter(Boolean), at = ORDER.test(w[0] ?? '') ? -1 : w.findIndex((x, i) => i > 0 && VERB.test(x));
  // "It runs on Fly" and "There is no dark mode" say nothing before the verb.
  if (/^(?:it|this|that|there|these|those)$/i.test(w[0] ?? '')) return cap(w.slice(0, 7));
  const l = (at > 0 && at <= 7 ? w.slice(0, at) : w.slice(0, 7)).filter((x) => !NUMBER.test(x));
  return cap(/^(?:the|a|an|our|my)$/i.test(l[0] ?? '') && l.length > 1 ? l.slice(1) : l);
}
const cap = (l) => { const t = l.join(' ').replace(/[,.;:!?]+$/, ''); return (t.charAt(0).toUpperCase() + t.slice(1)).slice(0, 110); };
/** The value in a sentence, when there is just one: an amount, or a number with what it counts. */
export function valueOf(sentence) {
  const s = String(sentence);
  if ((s.match(/\d[\d,.]*/g) ?? []).length !== 1) return '';
  return (/[$£€]\s?\d[\d,.]*[km]?\b|\b\d[\d,.]*\s?(?:%|(?!and\b|or\b|to\b|in\b|on\b|at\b|is\b|are\b)[a-z]+)/i.exec(s)?.[0] ?? '').replace(/[.,]$/, '');
}
/** An order to whoever works here is a rule. What is so is a decision. */
export const kindOf = (sentence) => (/^\s*(?:never|always|do not|don't|no\b|only|use|keep|ask|run|write|add|avoid|make sure|prefer|follow|every|each|all|nobody|commit|before|after|when(?:ever)?)\b|\b(?:must|never|always|should)\b/i.test(String(sentence)) ? 'rule' : 'decision');

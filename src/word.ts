// The owner's word, as text: is this a yes, did the very line stand in what they answered, and is this message a rule they gave? No model is asked. Whatever is not plainly so is not so.

const YES = 'yes|yep|yeah|yup|ok|okay|k|sure|sure thing|agreed|approved?|confirm|confirmed|correct|absolutely|definitely|certainly|of course|fine|perfect|lgtm|sounds good|looks good|good to go|go|go ahead|go for it|do it|do that|do them|please do|publish it|ship it|settle it|send it|install it|make it so|ja|jawohl|oui|si|sí|sim|claro|vale|да|はい|是|好|네|👍|✅';
const PLAIN = new RegExp(`^(?:${YES})(?: (?:(?:and )?(?:${YES})|please|thanks|thank you|by me|with me|both|all|all of (?:it|them)|all (?:two|three|four|five|six)|to (?:that|this|it|both|all|both of them|all of (?:it|them)|all (?:two|three|four|five|six))))*$`, 'u');
const REFUSES = /^(?:(?:absolutely|definitely|certainly|of course|surely|probably|rather|better|please|hell|oh|um|hm+|well|ok|okay|sure|actually)[\s,.!:;-]+)*(?:no\b(?! (?:problem|worries|need|doubt|objection))|nope\b|nah\b|don'?t\b|do not\b|stop\b|never\b|not\b(?! (?:bad|only|sure))|wait\b(?!.*[?？])|cancel\b|hold (?:on|off)\b|leave it\b|forget it\b|nein\b|non\b)/;
const KEEP_OFF = /\b(?:don'?t|do not|can'?t|can ?not|may not|must not|mustn'?t|shouldn'?t|should not) (?:do|publish|send|delete|forget|install|settle|change|start|post|touch)\b/, AGAINST = /[👎❌✖🚫⛔🛑✋🤚🙅]/u;
/** What one line of the owner says to something that was asked. A yes is all they said, out of this list and nothing beside it: "Yes, but change the title first" is not one, neither is "OK, now fix the tests", nor "ok" with a sign that is not known here. */
export function verdict(line: string): 'yes' | 'no' | 'ask' | 'other' {
  const t = line.normalize('NFC').trim().toLowerCase().replace(/[‘’]/g, "'").replace(/[\u{1f3fb}-\u{1f3ff}\ufe0f]/gu, '');
  if (AGAINST.test(t) || REFUSES.test(t) || KEEP_OFF.test(t)) return 'no';
  if (/[?？]/.test(t)) return 'ask';
  return PLAIN.test(t.replace(/[\s,.!;…\u2013\u2014-]+/gu, ' ').trim()) ? 'yes' : 'other';
}
/** The same for all they wrote without an answer in between. That is one reply, and one no in it is a no. */
export function replied(lines: readonly string[]): 'yes' | 'no' | 'ask' | 'other' {
  const all = lines.map(verdict);
  return all.includes('no') ? 'no' : all.length && all.every((x) => x === 'yes') ? 'yes' : all.includes('ask') ? 'ask' : 'other';
}

/** The same text whatever kind of quotation marks and however many spaces it is written with. Every other sign counts: $1.50 is not $150, and < is not >. */
export const plainly = (s: string): string => s.normalize('NFC').replace(/[“”„‟«»]/g, '"').replace(/[‘’‚‛]/g, "'").replace(/\s+/gu, ' ').trim();
/** Without the bold, italic or code marks that stand around the whole of it. */
function unset(s: string): string {
  let t = s.trim();
  for (let m; (m = /^(\*{1,3}|_{1,3}|`{1,3})([^]+)\1$/.exec(t)); ) t = m[2]!.trim();
  return t;
}
/** Signs that a chat reads as its own and does not show: a tag or a comment, the address behind a link, a sign behind a backslash, two stars. Words among them could be settled without anybody having seen them. */
export const HIDES = /<[a-z!/?]|\]\s*[([:]|\\[!-/:-@[-`{-~]|&#?\w{1,32};|\*[^*]*\*/i;
/** Did this very line stand in what the agent said, on a line of its own? Only a mark of a list or a quote before it, bold or code marks around it, spaces and the kind of quotation marks may differ.
 * What a chat folds away or leaves out was not shown: so there is no tag, comment or footnote in that message outside of a block of code, and no link or picture begins right above the line. */
export function shown(line: string, told: string): boolean {
  const want = plainly(line), rows = told.split('\n');
  if (!want || /<[a-z!/?]|^[ \t>]*\[[^\]\n]+\]:/im.test(told.replace(/^ {0,3}(`{3,}|~{3,})[^]*?(?:^ {0,3}\1|(?![^]))/gm, '\n'))) return false;
  return rows.some((row, i) => {
    let above = '';
    for (let k = i - 1; k >= 0 && /[^>\s]/.test(rows[k]!); k--) above = `${rows[k]}\n${above}`;
    if (/\]\s*[([]|\[[^\]]*$/.test(above)) return false;
    const m = /^\s*((?:>\s?)*)\s*(?:(?:[-*•+]|\d{1,2}[.)])\s+)?/.exec(row)!, quote = new RegExp(`^\\s*(?:>\\s?){${m[1]!.split('>').length - 1}}`);
    // A long line may have been broken, inside the same quote.
    for (let k = i, sum = row.slice(m[0].length); ; sum += ` ${rows[k]!.replace(quote, '')}`) {
      const got = plainly(unset(sum));
      if (got === want) return true;
      if (got.length > want.length + 6 || !rows[++k]?.trim() || !quote.test(rows[k]!)) return false;
    }
  });
}

/** How somebody says that a rule follows. It says that, and nothing about the rule. */
const OPENS = /^(?:(?:ok|okay|and|also|so|please|hey|hi)[,:]?\s+)*(?:(?:from (?:now|today) on(?:wards?)?|as of (?:now|today)|starting (?:now|today)|going forward|(?:please )?(?:remember|keep in mind|note)(?: this| that)?)\s*[:,]?\s+|(?:please )?(?:settle|remember|save|note|write down) (?:this|that|it)(?: as (?:a|the|our) (?:rule|decision))?\s*:\s*|(?:(?:a|the|our|my) )?(?:new )?(?:rule|decision)(?:\s*:\s*| is(?: that)?\s*[:,]?\s+)){1,3}/i;
const same = (a: string, b: string): boolean => {
  const [x, y] = [a, b].map((s) => plainly(s).replace(/(?<!\.)\.$/, '')).map((s) => s.slice(0, 1).toLowerCase() + s.slice(1));
  return !!x && x === y;
};
/** Is this message of the owner's nothing but such an opening and this very statement? Then it is their word for it already. Anything else that stands there makes it something to ask about. */
export function ruleIn(message: string, statement: string): boolean {
  const open = OPENS.exec(message.trim())?.[0];
  return !!open && message.length <= 600 && !/[?？]/.test(message) && (same(message.trim().slice(open.length), statement) || same(message, statement));
}
/** Is it called by words that stand in that sentence, in one form or another? Whatever else an agent writes there would be read by others as the owner's. */
export const namedBy = (subject: string, sentence: string): boolean => {
  const stem = (w: string) => w.slice(0, Math.max(3, w.length - 3)), words = (s: string) => plainly(s).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [], there = words(sentence), all = words(subject);
  return all.length > 0 && subject.length <= 80 && all.every((w) => there.some((x) => x.startsWith(stem(w)) && w.startsWith(stem(x))));
};
/** Does this amount or name stand in that sentence as it is, and not as a part of another one? */
export function partOf(part: string, sentence: string): boolean {
  const p = plainly(part);
  return !!p && new RegExp(`(?<![\\p{L}\\p{N}]|\\p{N}[.,:/]|[-−+<>≤≥=~±]\\s?)${p.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')}(?![\\p{L}\\p{N}%]|[.,:/]\\p{N})`, 'u').test(plainly(sentence));
}

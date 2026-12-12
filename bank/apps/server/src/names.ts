// The key people and organization names are matched by (people.ts), also as SQL tb_namekey (db.ts).

/** The key names are matched by: no case, accents, punctuation or titles (Dr, Mr, Inc, Ltd…). */
export function nameKey(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N} ]+/gu, ' ')
    .replace(/\b(dr|mr|mrs|ms|prof|inc|ltd|llc|gmbh|corp|co|plc|the)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
/**
 * How `text` itself spells a name with this key (the shortest run of its words that matches), or null if it doesn't.
 * A name inferred from a quote is shown as the quote spells it, never as some other spelling with the same key.
 */
export function spelledIn(text: string, key: string): string | null {
  if (!key) return null;
  const words = [...text.matchAll(/[\p{L}\p{N}\p{M}]+/gu)];
  let best: string | null = null;
  for (let i = 0; i < words.length; i++) {
    for (let j = i; j < Math.min(words.length, i + 12); j++) {
      const span = text.slice(words[i]!.index, words[j]!.index + words[j]![0].length);
      if (nameKey(span) === key) {
        if (best === null || span.length < best.length) best = span;
        break;
      }
    }
  }
  return best;
}

// Work can end with a question in its last words: "Want me to apply the fix?" Codex has no other way to ask in ordinary work. T3 Code then says "finished", and the agent stands still until somebody answers.
/** The question a text ends with, or null. */
export function lastQuestion(text: string | null | undefined): string | null {
  const t = String(text ?? '').trim().replace(/[*_`\s]+$/, ''), last = t.split(/(?<=[.!?:])\s+|\n+/).filter(Boolean).at(-1)?.replace(/^[-*>#\s]+/, '').replace(/\*\*|__|`/g, '') ?? '';
  return /\?$/.test(last) && last.length > 5 ? last.slice(0, 300) : null;
}
/** Can it be answered with a plain yes? Not when there is a choice in it, or when it wants to know something. */
export const yesDoes = (q: string): boolean => /^(?:want me|would you like me|do you want me|shall i|should i|may i|can i|approve|ok(?:ay)? to|ready for me)\b/i.test(q) && !/\bor\b/i.test(q);

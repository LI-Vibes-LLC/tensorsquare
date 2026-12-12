import { lineDiff, splitSections } from './docpress.js';

// What changed between a project's accepted brief and the newer one waiting for the owner (J, docs/briefs.md): by
// section (CommonMark headings, docpress.ts splitSections), a section matched by its heading. A change only in
// whitespace isn't one.

export interface BriefComparison {
  added: { name: string; text: string }[];
  removed: { name: string; text: string }[];
  /** Each changed section, line by line (null when too large to compare line by line: both shown whole). */
  changed: { name: string; lines: { op: ' ' | '-' | '+'; line: string }[] | null; before?: string; after?: string }[];
  unchanged: number;
}

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Sections by heading (the second of two with the same heading as "Name (2)"), in order. */
function sections(md: string): Map<string, { name: string; text: string }> {
  const out = new Map<string, { name: string; text: string }>();
  for (const s of splitSections(md)) {
    const base = s.name.trim() || '(before the first heading)';
    let name = base;
    for (let n = 2; out.has(name.toLowerCase()); n++) name = `${base} (${n})`;
    const text = md.slice(s.start, s.end).trimEnd();
    if (!squash(text)) continue;
    out.set(name.toLowerCase(), { name, text });
  }
  return out;
}

export function compareBriefs(before: string, after: string): BriefComparison {
  const a = sections(before);
  const b = sections(after);
  const out: BriefComparison = { added: [], removed: [], changed: [], unchanged: 0 };
  for (const [key, s] of b) {
    const old = a.get(key);
    if (!old) out.added.push(s);
    else if (squash(old.text) === squash(s.text)) out.unchanged++;
    else {
      const lines = lineDiff(old.text, s.text);
      out.changed.push(lines ? { name: s.name, lines } : { name: s.name, lines, before: old.text, after: s.text });
    }
  }
  for (const [key, s] of a) if (!b.has(key)) out.removed.push(s);
  return out;
}

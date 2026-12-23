// All that was settled, as one Markdown file a person can read and take elsewhere. No lock: this and the backup are the owner's.
import type { Bank } from './bank.ts';
import type { Fact } from './schema.ts';

const KIND: [string, string][] = [['rule', 'Rules'], ['decision', 'Decisions'], ['promise', 'Promises'], ['lesson', 'Lessons']];
const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
export function asText(bank: Bank, now = Date.now()): string {
  const out = [`# What is settled`, '', `Saved from TensorBank on ${bank.dayOf(now)}. Struck through: what it replaced.`], all = bank.facts({ includeOld: true }) as Fact[];
  for (const p of bank.projects()) {
    const mine = all.filter((f) => f.project === p.key), head = mine.filter((f) => f.status === 'current' && f.level === 'settled'), open = mine.filter((f) => f.status === 'suggested');
    if (!mine.length) continue;
    out.push('', `## ${p.name}`);
    for (const [kind, title] of KIND) {
      const l = head.filter((f) => f.kind === kind);
      if (!l.length) continue;
      out.push('', `### ${title}`, '');
      for (const f of l) {
        out.push(`- **${flat(f.subject)}**: ${flat(f.statement)}${f.exception ? ` Except: ${flat(f.exception)}` : ''}${f.because ? ` Because: ${flat(f.because)}` : ''}${f.due ? ` Due ${bank.dayOf(f.due)}.` : ''} (since ${bank.dayOf(f.from)})`);
        for (let old = f.replaces ? mine.find((x) => x.id === f.replaces) : undefined, n = 0; old && n < 20; old = old.replaces ? mine.find((x) => x.id === old!.replaces) : undefined, n++) out.push(`  - ~~${flat(old.statement)}~~ (from ${bank.dayOf(old.from)}${old.to ? ` to ${bank.dayOf(old.to)}` : ''})`);
      }
    }
    if (open.length) out.push('', '### Not settled', '', ...open.map((f) => `- ${flat(f.statement)} (${f.by}, ${bank.dayOf(f.from)})`));
  }
  return `${out.join('\n')}\n`;
}

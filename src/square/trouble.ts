// What stopped and nobody would notice: a backup that did not run, an agent whose key is refused, a helper that failed in the night. Facts, each with a way on.
import type { Db } from '../core/db.ts';
import type { Connections } from '../connections.ts';

export interface Trouble { id: string; what: string; more: string; go: 'backup' | 'settings' | 'make' }
const DAY = 86_400_000;
const NAMES: Record<string, string> = { drafts: 'Drafts', reply: 'A reply', episode: 'The Night Shift', stranger: 'The Stranger', leftover: 'Leftovers', revise: 'A new version of a draft', scout: 'The Loop', trial: 'A test in the Loop', report: 'A model test', guess: 'A guess' };
export function trouble(d: { db: Db; connections: Connections; lastBackup: () => number | null; hidden: (id: string) => boolean; now?: number }): Trouble[] {
  const now = d.now ?? Date.now(), out: Trouble[] = [], last = d.lastBackup(), days = (t: number) => Math.floor((now - t) / DAY), born = d.db.get('SELECT MIN(created_at) at FROM sessions')?.at as number | null;
  if (last !== null && now - last > 3 * DAY) out.push({ id: `backup:${days(last)}`, what: `The last backup is ${days(last)} days old`, more: 'With the background service it runs once a day by itself. Make one now, and look with “tensorsquare doctor” why it stopped.', go: 'backup' });
  if (last === null && born && now - born > 2 * DAY) out.push({ id: `backup:none:${days(born)}`, what: 'There is no backup yet', more: 'Without one, everything here goes with this disk.', go: 'backup' });
  for (const r of d.connections.refused(now - DAY)) out.push({ id: `key:${r.name ?? '?'}:${new Date(r.at).toISOString().slice(0, 10)}`, what: r.name ? `“${r.name}” still asks with a key you removed` : 'Something asks for the memory with a wrong key', more: `${r.n === 1 ? 'Once' : `${r.n} times`} in the last day. Agents there work without your rules. ${r.name ? 'Connect it again, or take TensorBank out of it.' : 'Look at the connector file on the computer you set up last.'}`, go: 'settings' });
  // One line for each kind, the newest. The words of the error are T3 Code's or ours, never the work's.
  const seen = new Set<string>();
  for (const h of d.db.all(`SELECT id, purpose, error, finished_at FROM helpers WHERE status = 'failed' AND finished_at > ? ORDER BY finished_at DESC LIMIT 20`, now - DAY)) if (!seen.has(h.purpose)) { seen.add(h.purpose); out.push({ id: `helper:${h.id}`, what: `${NAMES[h.purpose] ?? 'A helper'}: the agent stopped before it was done`, more: String(h.error ?? 'No reason was given.').slice(0, 200), go: 'make' }); }
  return out.filter((x) => !d.hidden(x.id)).slice(0, 5);
}

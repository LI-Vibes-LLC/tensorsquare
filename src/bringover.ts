// Brings what an earlier TensorBank holds into this one: from TensorSquare 0.1, or from a TensorBank that ran on its own.
// It reads a copy of that database and changes nothing in it. What people and agents wrote comes along, with the day it is from
// and who wrote it. What programs made of it by themselves (activity, conflict reports, parts of digests) does not.
// Nothing that comes in is settled: only the owner settles, here. It can be run again for what was added since, and taken back whole.
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { type Bank, PROJECT_KEY } from './bank/bank.ts';
import type { Role, Source } from './bank/schema.ts';
import type { Db, Row } from './core/db.ts';
import { str, UserError } from './core/util.ts';
import type { Marks, SettingsStore } from './settings.ts';

export const PARTS = ['notes', 'summaries', 'decisions', 'conversations', 'voice'] as const;
export type Part = (typeof PARTS)[number];
/** What comes along unless the owner says otherwise. Whole conversations are long, and their summaries say what came of them. */
export const USUAL: readonly Part[] = ['notes', 'summaries', 'decisions', 'voice'];
/** Everything from there carries this in front, so it is known again: no second copy, and one way back. */
const REF = 'tensorbank/';
const MOST = 390_000, TURN = 4000;
interface Item { part: Exclude<Part, 'voice'>; ref: string; old: string | null; source: Source; role: Role; author: string; at: number; title: string; text: string }
interface Old { items: Item[]; voice: string | null; left: Record<string, number>; from: number | null; to: number | null }
export interface Here { bank: Bank; db: Db; settings: SettingsStore; marks: Marks }
export interface Plan { parts: { part: Part; n: number; letters: number }[]; projects: { old: string | null; to: string; name: string; isNew: boolean; n: number }[]; left: [string, number][]; from: number | null; to: number | null }
export interface Done { added: number; here: number; changed: number; refused: number; secrets: number; voice: 'taken' | 'kept' | null }

/** Who wrote it, by the name people know. */
const NAMES: Record<string, string> = { codex: 'Codex', 'claude-code': 'Claude Code', 'claude-ai': 'Claude', chatgpt: 'ChatGPT', 'chatgpt-memory': 'ChatGPT', assistant: 'An assistant', manual: 'You' };
const named = (s: unknown) => NAMES[String(s)] ?? (String(s ?? '').replace(/[-_]+/g, ' ').replace(/^\p{Ll}/u, (c) => c.toUpperCase()).slice(0, 80) || 'An agent');
const MADE = new Set(['digest', 'summary', 'brief', 'document']);
const LEFT: Record<string, string> = { activity: 'lines of the app’s own diary', 'conflict-report': 'reports about possible conflicts', 'digest-part': 'parts of summaries', commitments: 'lists that are brought as decisions', briefing: 'daily briefings', 'weekly-review': 'weekly reviews' };
const time = (...v: unknown[]) => { for (const x of v) { const t = typeof x === 'string' ? Date.parse(x) : NaN; if (Number.isFinite(t) && t > 0) return Math.min(t, Date.now()); } return Date.now(); };
/** At a line, a sentence or at least a word, and it says so. */
const cut = (t: string, n: number) => {
  if (t.length <= n) return t;
  const s = t.slice(0, n - 20), at = Math.max(s.lastIndexOf('\n'), s.search(/[.!?]\s[^.!?]*$/) + 1);
  return `${(at > n * 0.6 ? s.slice(0, at) : s.replace(/\s+\S*$/, '')).trimEnd()}\n[It went on.]`;
};
/** Put there by a program under the owner's name: orders to helpers, notices, whole files. */
const NOT_TYPED = /^\s*(?:<[a-z][\w-]*>|\[[A-Z][^\]\n]{2,60} helper|# AGENTS\.md|Caveat: |This session is being continued|\[Request interrupted)/;
/** One conversation as pairs: what was asked, and the last thing the agent said before the next question. What tools printed is left out. */
export function turns(body: string): { at: number; you: string; agent: string; who: string }[] {
  const out: { at: number; you: string; agent: string; who: string }[] = [], heads = [...body.matchAll(/^### (You|Codex|Claude|Assistant|Tool) · (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) UTC$/gm)];
  heads.forEach((h, i) => {
    const text = body.slice(h.index + h[0].length, heads[i + 1]?.index ?? body.length).trim(), at = Date.parse(`${h[2]!.replace(' ', 'T')}:00Z`);
    if (!text || h[1] === 'Tool') return;
    if (h[1] === 'You') return void out.push({ at, you: NOT_TYPED.test(text) ? '' : text, agent: '', who: '' });
    const last = out.at(-1);
    if (last) (last.agent = text), (last.who = h[1] === 'Claude' ? 'Claude Code' : h[1] === 'Codex' ? 'Codex' : 'Assistant');
  });
  return out.filter((t) => t.you && t.agent);
}

/** Reads the copy. Refuses anything that is not such a database, before a word of it is used. */
function read(file: string): Old {
  let raw: DatabaseSync;
  try {
    if (!fs.statSync(file).isFile()) throw new Error();
    raw = new DatabaseSync(file, { readOnly: true });
  } catch {
    throw new UserError(`${file} cannot be read. Give the path of a copy of tensorbank.db.`);
  }
  try {
    const all = (sql: string) => raw.prepare(sql).all() as Row[], has = (table: string, ...columns: string[]) => { const c = new Set(all(`PRAGMA table_info(${table})`).map((x) => x.name)); return columns.every((x) => c.has(x)); };
    let ok = false;
    try {
      ok = has('records', 'id', 'kind', 'type', 'title', 'project', 'source', 'body_md', 'origin_kind', 'review_state', 'lifecycle_state', 'is_fixture', 'source_created_at', 'created_at');
    } catch { /* not a database */ }
    if (!ok) throw new UserError('That is not the database of a TensorBank. It is called tensorbank.db.');
    const canon = new Map<string, string>(!has('project_aliases', 'alias', 'canonical') ? [] : all('SELECT alias, canonical FROM project_aliases WHERE canonical IS NOT NULL').map((x) => [String(x.alias).toLowerCase(), String(x.canonical)]));
    const project = (p: unknown) => (typeof p === 'string' && p.trim() ? canon.get(p.trim().toLowerCase()) ?? p.trim() : null);
    const items: Item[] = [], left: Record<string, number> = {}, leave = (why: string) => void (left[why] = (left[why] ?? 0) + 1), kept = new Map<string, Row>();
    let from: number | null = null, to: number | null = null;
    const bots = new Set(!has('principals', 'name', 'kind') ? [] : all("SELECT name FROM principals WHERE kind = 'agent'").map((x) => String(x.name).toLowerCase()));
    for (const r of raw.prepare('SELECT * FROM records ORDER BY created_at, id').iterate() as Iterable<Row>) {
      const at = time(r.source_created_at, r.observed_at, r.created_at), made = time(r.created_at);
      from = from === null ? made : Math.min(from, made);
      to = to === null ? made : Math.max(to, made);
      if (r.is_fixture) { leave('made-up examples'); continue; }
      if (r.type in LEFT && (r.kind === 'derived' || r.type === 'activity')) { leave(LEFT[r.type]!); continue; }
      if (r.review_state === 'rejected') { leave('things you turned down'); continue; }
      if (r.lifecycle_state !== 'active') { leave('things that were replaced, put away or deleted'); continue; }
      const text = String(r.body_md ?? '').trim(), title = String(r.title ?? '').replace(/\s+/g, ' ').slice(0, 290);
      if (!text) { leave('empty ones'); continue; }
      kept.set(r.id, r);
      const one = { old: project(r.project), at, title }, bot = bots.has(String(r.source).toLowerCase());
      if (r.kind === 'derived') {
        if (!MADE.has(r.type)) { leave('other things a program made'); continue; }
        items.push({ ...one, part: 'summaries', ref: `${REF}${r.id}`, source: 'note', role: 'agent', author: 'TensorBank, by an assistant', text: cut(text, MOST) });
      } else if (r.type === 'conversation') {
        // Who typed these cannot be shown any more, so none of it counts as the owner's own word.
        turns(text).forEach((t, n) => items.push({ ...one, part: 'conversations', ref: `${REF}${r.id}#${n + 1}`, source: 'note', role: 'agent', author: `A conversation in ${t.who}`, at: Number.isFinite(t.at) ? t.at : at, text: `Asked: ${cut(t.you, TURN)}\n\n${t.who}: ${cut(t.agent, TURN)}` }));
      } else {
        // The owner's own is theirs. What a bot or a page brought stays information from outside.
        const mine = r.origin_kind === 'owner', outside = bot || r.origin_kind === 'agent' || r.origin_kind === 'source';
        items.push({ ...one, part: 'notes', ref: `${REF}${r.id}`, source: mine ? 'note' : bot || r.origin_kind === 'agent' ? 'bot' : outside ? 'import' : 'note', role: mine ? 'owner' : outside ? 'outside' : 'agent', author: mine ? 'You' : named(r.source), text: cut(text, MOST) });
      }
    }
    // Decisions and promises an assistant read out of something, together, one list for each thing they were read in.
    if (has('commitments', 'id', 'kind', 'text', 'who', 'due_date', 'why', 'source_record_id', 'status')) {
      const by = new Map<string, Row[]>();
      for (const c of all("SELECT * FROM commitments WHERE status != 'dropped' ORDER BY created_at, id")) if (kept.has(c.source_record_id) && String(c.text ?? '').trim()) (by.get(c.source_record_id) ?? by.set(c.source_record_id, []).get(c.source_record_id)!).push(c);
      for (const [rid, list] of by) {
        const r = kept.get(rid)!, line = (c: Row) => { const t = String(c.text).replace(/\s+/g, ' ').trim(); return `- ${c.kind === 'decision' ? 'Decided' : c.status === 'done' ? 'Promised, and done' : 'Promised'}: ${t}${/[.!?]$/.test(t) ? '' : '.'}${c.who ? ` By ${String(c.who).trim()}.` : ''}${c.due_date ? ` Due ${c.due_date}.` : ''}${c.why ? ` Because: ${String(c.why).replace(/\s+/g, ' ').trim()}` : ''}`; };
        items.push({ part: 'decisions', ref: `${REF}decisions/${rid}`, old: project(r.project), source: 'note', role: 'agent', author: 'TensorBank, by an assistant', at: time(r.source_created_at, r.observed_at, r.created_at), title: `Decided and promised in: ${r.title}`.slice(0, 290), text: list.map(line).join('\n') });
      }
    }
    const voice = has('voice_guides', 'guide_md', 'status', 'version') ? (all("SELECT guide_md FROM voice_guides WHERE status = 'confirmed' ORDER BY version DESC LIMIT 1")[0]?.guide_md as string | undefined)?.replace(/ ?\[vi_[\w-]+\]/g, '').trim() || null : null;
    return { items, voice, left, from, to };
  } finally {
    raw.close();
  }
}

const flat = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '');
/** A project by the key it has in T3 Code ("github.com/owner/name", "shop~a1b2c3"): what is brought over finds it there, also when T3 Code is connected only later. */
const isKey = (v: string) => PROJECT_KEY.test(v) && (v.includes('/') || /~[0-9a-f]{6}$/.test(v)), stem = (key: string) => key.split('/').at(-1)!.replace(/~[0-9a-f]{6}$/, '');
/** Where the things of an old project go: where the owner says, else to the project of that name, else to a new one of that name. Without a project they belong to none. */
function places(bank: Bank, olds: (string | null)[], say: Record<string, string>): Map<string | null, { to: string; name: string; isNew: boolean }> {
  const all = bank.projects(), find = (v: string) => all.find((p) => p.key === v) ?? all.find((p) => flat(p.name) === flat(v)), out = new Map<string | null, { to: string; name: string; isNew: boolean }>(), said = new Map(Object.entries(say).map(([k, v]) => [flat(k), v]));
  for (const k of said.keys()) if (!olds.some((o) => o && flat(o) === k)) throw new UserError(`There is no project called “${Object.keys(say).find((x) => flat(x) === k)}” in the old TensorBank.`);
  for (const old of olds) {
    const want = old === null ? 'general' : said.get(flat(old)) ?? old, p = find(want), its = olds.filter((o): o is string => !!o && said.get(flat(o)) === want);
    out.set(old, p ? { to: p.key, name: p.name, isNew: false } : isKey(want) ? { to: want, name: its.find((o) => flat(o) === flat(stem(want))) ?? its[0]!, isNew: true } : { to: want.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 100) || 'old-project', name: want.slice(0, 120), isNew: true });
  }
  return out;
}
const olds = (o: Old) => [...new Set(o.items.map((i) => i.old))];

/** What is in it and where it would go. Changes nothing, here or there. */
export function look(h: Pick<Here, 'bank'>, file: string, say: Record<string, string> = {}): Plan {
  const o = read(file), at = places(h.bank, olds(o), say), n = (p: Part) => o.items.filter((i) => i.part === p);
  return {
    parts: PARTS.map((part) => (part === 'voice' ? { part, n: +!!o.voice, letters: o.voice?.length ?? 0 } : { part, n: n(part).length, letters: n(part).reduce((s, i) => s + i.text.length, 0) })),
    projects: [...at].map(([old, p]) => ({ old, ...p, n: o.items.filter((i) => i.old === old && USUAL.includes(i.part)).length })).sort((a, b) => b.n - a.n),
    left: Object.entries(o.left).sort((a, b) => b[1] - a[1]), from: o.from, to: o.to,
  };
}

let busy = false;
/** Brings it over, a few at a time so the app goes on answering. What is here already stays as it is; what was changed there since is taken again. */
export async function bring(h: Here, file: string, take: readonly Part[] = USUAL, say: Record<string, string> = {}): Promise<Done> {
  if (busy) throw new UserError('That is under way already.', 409);
  busy = true;
  try {
    const { bank, db, settings, marks } = h, o = read(file), at = places(bank, olds(o), say), done: Done = { added: 0, here: 0, changed: 0, refused: 0, secrets: 0, voice: null };
    const items = o.items.filter((i) => take.includes(i.part));
    for (let k = 0; k < items.length; k += 25) {
      db.tx(() => {
        for (const i of items.slice(k, k + 25)) {
          const p = at.get(i.old)!, had = db.all('SELECT id, text FROM bank_evidence WHERE ref = ?', i.ref);
          if (p.isNew && !db.get('SELECT 1 x FROM bank_projects WHERE key = ?', p.to)) {
            bank.ensureProject({ key: p.to, name: p.name });
            marks.set('broughtProjects', JSON.stringify([...(JSON.parse(marks.get('broughtProjects') ?? '[]') as string[]), p.to]));
          }
          // Cleaned as the bank cleans what it keeps, so a second run finds everything as it left it.
          const text = bank.redact(str(i.text, 'text', 400_000, { multiline: true })).text;
          if (had.some((x) => x.text === text)) { done.here++; continue; }
          for (const x of had) bank.takeBack(x.id);
          const r = bank.addEvidence({ project: p.to, source: i.source, ref: i.ref, author: i.author, role: i.role, at: i.at, title: i.title || undefined, text: i.text });
          if (!r) done.refused++;
          else (done.secrets += r.redacted), had.length ? done.changed++ : done.added++;
        }
      });
      await new Promise((r) => setImmediate(r));
    }
    if (o.voice && take.includes('voice')) {
      // How the owner sounds is theirs to say. What they wrote here already stays.
      const now = settings.get('voice'), v = bank.redact(cut(o.voice, 5900)).text;
      if (now && now !== v) done.voice = 'kept';
      else {
        settings.set({ voice: v });
        marks.set('broughtVoice', v);
        done.voice = 'taken';
      }
    }
    return done;
  } finally {
    busy = false;
  }
}
/** Takes all of it back out: what came from there, the projects that were made for it and hold nothing else, and the voice if it was not changed since. What the owner settled meanwhile stays, without its source. */
export function takeBack(h: Here): { removed: number; projects: number; voice: boolean } {
  const { bank, db, settings, marks } = h;
  return db.tx(() => {
    const all = db.all('SELECT id FROM bank_evidence WHERE ref LIKE ?', `${REF}%`), v = marks.get('broughtVoice'), voice = !!v && settings.get('voice') === v;
    for (const e of all) bank.takeBack(e.id);
    if (voice) settings.set({ voice: '' });
    const made = JSON.parse(marks.get('broughtProjects') ?? '[]') as string[], empty = made.filter((k) => !db.get('SELECT 1 x FROM tasks WHERE project = ? UNION SELECT 1 FROM aims WHERE project = ?', k, k) && bank.dropEmpty(k));
    marks.set('broughtProjects', JSON.stringify(made.filter((k) => !empty.includes(k))));
    marks.set('broughtVoice', '');
    return { removed: all.length, projects: empty.length, voice };
  });
}
